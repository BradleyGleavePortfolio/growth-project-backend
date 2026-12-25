/**
 * LS lens, round 1 on COACH-COUNT-BE, point 4: every answer of the sign-in service, through the
 * real client library (only the network is a stub), as the person and the lock see it.
 */
process.env.SUPABASE_URL = 'https://auth.example.test';
process.env.SUPABASE_ANON_KEY = 'anon-test';
import { Logger } from '@nestjs/common';
import { AuthService } from '../src/auth/auth.service';
import { LoginThrottleResetService } from '../src/throttler/login-throttle-reset.service';

const cast = <T>(value: unknown): T => value as T;
const WRONG = 'Invalid email or password';
const CONFIRM = 'Email not confirmed. Please check your inbox and verify your email first.';
const json = (status: number, body: object) => async () =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'x-supabase-api-version': '2024-01-01' },
  });
const html = (status: number) => async () => new Response('<html>no</html>', { status });
const broken = (name: string) => async () => {
  throw Object.assign(new Error('the network'), { name });
};

describe('LS round 1: what sign-in answers', () => {
  const real = globalThis.fetch;
  const lines: string[] = [];
  beforeAll(() => {
    for (const level of ['log', 'warn', 'error'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation((...m: unknown[]) => {
        lines.push(m.map(String).join(' '));
      });
    }
  });
  afterAll(() => {
    globalThis.fetch = real;
    jest.restoreAllMocks();
  });

  async function ask(net: () => Promise<Response>, email = 'known@example.test') {
    globalThis.fetch = cast(jest.fn(net));
    const audit = { write: jest.fn(async () => undefined) };
    const reset = new LoginThrottleResetService(undefined);
    const counted = jest.spyOn(reset, 'recordAccountFailure');
    const prisma = {
      user: {
        findUnique: async ({ where }: { where: { email?: string } }) =>
          where.email === 'known@example.test' ? { id: 'u', email: where.email } : null,
        findFirst: async () => null,
      },
    };
    const service = new AuthService(
      cast(prisma),
      cast({}),
      cast({}),
      cast(audit),
      cast({}),
      cast({}),
      reset,
    );
    const err = cast<{ getStatus?: () => number; message: string }>(
      await service.login(email, 'guess').then(
        () => null,
        (e: unknown) => e,
      ),
    );
    await new Promise((r) => setImmediate(r));
    return {
      status: err?.getStatus?.() ?? 'thrown',
      says: err?.message,
      counted: counted.mock.calls.length,
      audited: audit.write.mock.calls.length,
    };
  }

  const refused: Array<[string, () => Promise<Response>, string]> = [
    [
      '400 invalid credentials',
      json(400, { code: 'invalid_credentials', message: 'Invalid login credentials' }),
      WRONG,
    ],
    [
      '400 old shape',
      json(400, { error: 'invalid_grant', error_description: 'Invalid login credentials' }),
      WRONG,
    ],
    [
      '400 not confirmed',
      json(400, { code: 'email_not_confirmed', message: 'Email not confirmed' }),
      CONFIRM,
    ],
    ['401', json(401, { message: 'Invalid API key' }), WRONG],
    ['403', json(403, { message: 'Forbidden' }), WRONG],
    ['422', json(422, { code: 'validation_failed', message: 'Unable to validate' }), WRONG],
  ];
  it.each(refused)(
    'pin: %s is a refusal, counted and audited, in the words of today',
    async (_n, net, words) => {
      for (const who of ['known@example.test', 'nobody@example.test']) {
        expect(await ask(net, who)).toEqual({ status: 401, says: words, counted: 1, audited: 1 });
      }
    },
  );

  const faults: Array<[string, () => Promise<Response>]> = [
    ['429', json(429, { code: 'over_request_rate_limit', message: 'Request rate limit reached' })],
    [
      '500',
      json(500, {
        code: 'unexpected_failure',
        message: 'Email confirm failed for known@example.test',
      }),
    ],
    ['500 html', html(500)],
    ['502', html(502)],
    ['503', html(503)],
    ['504', html(504)],
    ['520', html(520)],
    ['no answer', broken('TypeError')],
    ['a timeout', broken('AbortError')],
    ['200 without a session', json(200, {})],
  ];
  it.each(faults)(
    '%s is a fault: 503, not counted, not audited, no address in a log',
    async (_n, net) => {
      for (const who of ['known@example.test', 'nobody@example.test']) {
        const from = lines.length;
        expect(await ask(net, who)).toEqual({
          status: 503,
          says: expect.stringContaining('temporarily unavailable'),
          counted: 0,
          audited: 0,
        });
        expect(lines.slice(from).join('\n')).not.toMatch(/example\.test|guess/);
      }
    },
  );
});
