import 'reflect-metadata';
import { BadRequestException, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuthController } from '../src/auth/auth.controller';
import { GoogleAuthDto } from '../src/auth/auth.dto';
import { AuthService } from '../src/auth/auth.service';
import { AuditService } from '../src/audit/audit.service';

// GOOGLE-SIGNIN-DIRECT-BE (#ALM-E109, #203-E164): POST /auth/google takes an
// optional `create_account` (boolean, default true: today's behaviour). With
// `false` the exchange signs an existing account in (plus
// `account_exists: true`) and, when no account matches the Google identity or
// its email, answers `{ access_token, is_new_user: false, account_exists:
// false }` with no `user`: no row, no analytics event, no coach sign-up slot,
// no invite attach. The phone uses it to open Google's account chooser at
// once and send a brand-new account to onboarding before anything is created.
// GET /auth/signup-policy advertises `provider_account_check: true`, because
// an older backend answers 400 to the unknown field (forbidNonWhitelisted).
//
// The harness (Supabase stub, in-memory Prisma double with a real
// transaction rollback, analytics / invite / throttle doubles) is the one in
// test/auth-signup-role-choice.spec.ts.

const hooks = (): any => globalThis;
const asRecord = (obj: object): any => obj;

jest.mock('@supabase/supabase-js', () => {
  const actual = jest.requireActual('@supabase/supabase-js');
  return {
    ...actual,
    createClient: jest.fn(() => ({
      auth: {
        signUp: (...args: any[]) => hooks().__supaSignUp?.(...args),
        signInWithIdToken: (...args: any[]) => hooks().__supaSignInWithIdToken?.(...args),
        signInWithPassword: () => Promise.resolve({ error: { message: 'not mocked' } }),
        getUser: jest.fn(),
        resetPasswordForEmail: jest.fn(),
        admin: {
          deleteUser: (...args: any[]) => hooks().__supaAdminDeleteUser?.(...args),
          getUserById: (...args: any[]) => hooks().__supaAdminGetUserById?.(...args),
        },
      },
    })),
  };
});

const makeInviteCodesMock = (): any => ({
  validate: jest.fn(),
  previewCode: jest.fn(async () => ({ valid: true })),
  attachUserToCoachByCode: jest.fn(async () => ({ role: 'student', coach_id: 'coach-1' })),
  createForCoach: jest.fn(),
  listForCoach: jest.fn(),
  revokeForCoach: jest.fn(),
});
const makeAnalyticsMock = (): any => ({
  capture: jest.fn(),
  identify: jest.fn(),
  onModuleDestroy: jest.fn(),
});
const makeVerifierMock = (configured: boolean): any => ({
  isConfigured: jest.fn(() => configured),
  getAudiences: jest.fn(() => (configured ? ['test.apps.googleusercontent.com'] : [])),
  verify: jest.fn(),
});
const makeThrottleMock = (): any => ({
  consumeOAuthCoachSignupSlot: jest.fn(async () => {}),
  resetLoginCounters: jest.fn(async () => {}),
  guardPasswordLogin: jest.fn((_email: string, attempt: () => Promise<unknown>) => attempt()),
});

function p2002(target: string[]): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
    code: 'P2002',
    clientVersion: 'test',
    meta: { target },
  });
}

// In-memory Prisma double (copied from the role-choice spec): unique
// constraints throw P2002, `$transaction` restores every table when its
// callback throws, and `user.findFirst` honours `mode: 'insensitive'`.
function buildPrisma(seed: { users?: any[] } = {}) {
  const state: any = { users: [...(seed.users ?? [])], profiles: [], subs: [], audits: [] };
  let seq = 0;
  const tables: any = {
    user: {
      findUnique: jest.fn(async ({ where }: any) => {
        if (where.id) return state.users.find((u: any) => u.id === where.id) ?? null;
        if (where.email) return state.users.find((u: any) => u.email === where.email) ?? null;
        if (where.supabase_id)
          return state.users.find((u: any) => u.supabase_id === where.supabase_id) ?? null;
        return null;
      }),
      findFirst: jest.fn(async ({ where }: any) => {
        const cond = where?.email;
        if (cond && typeof cond === 'object' && cond.mode === 'insensitive') {
          const needle = String(cond.equals).toLowerCase();
          return state.users.find((u: any) => String(u.email).toLowerCase() === needle) ?? null;
        }
        return null;
      }),
      create: jest.fn(async ({ data }: any) => {
        if (state.users.some((u: any) => u.email === data.email)) throw p2002(['email']);
        if (data.supabase_id && state.users.some((u: any) => u.supabase_id === data.supabase_id))
          throw p2002(['supabase_id']);
        const row = { id: `u-${++seq}`, coach_id: null, archived_at: null, ...data };
        state.users.push(row);
        return row;
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const row = state.users.find((u: any) => u.id === where.id);
        Object.assign(row, data);
        return row;
      }),
    },
    coachSubscription: {
      upsert: jest.fn(async ({ create }: any) => {
        const row = { id: `sub-${++seq}`, ...create };
        state.subs.push(row);
        return row;
      }),
    },
    coachProfile: {
      findUnique: jest.fn(async ({ where }: any) => {
        if (where.invite_code)
          return state.profiles.find((p: any) => p.invite_code === where.invite_code) ?? null;
        return null;
      }),
      create: jest.fn(async ({ data }: any) => {
        const row = { id: `cp-${++seq}`, ...data };
        state.profiles.push(row);
        return row;
      }),
    },
    auditLog: {
      create: jest.fn(async ({ data }: any) => {
        const row = { id: `al-${++seq}`, created_at: new Date(), ...data };
        state.audits.push(row);
        return row;
      }),
    },
  };
  tables.$transaction = jest.fn(async (cb: any) => {
    const snapshot = JSON.parse(JSON.stringify(state));
    try {
      return await cb(tables);
    } catch (err) {
      for (const k of Object.keys(state)) {
        state[k].length = 0;
        state[k].push(...snapshot[k]);
      }
      throw err;
    }
  });
  Object.defineProperty(tables, '_users', { get: () => state.users });
  Object.defineProperty(tables, '_subs', { get: () => state.subs });
  Object.defineProperty(tables, '_profiles', { get: () => state.profiles });
  Object.defineProperty(tables, '_audits', { get: () => state.audits });
  return tables;
}

function buildService(prisma: any) {
  const inviteCodes = makeInviteCodesMock();
  const analytics = makeAnalyticsMock();
  const throttle = makeThrottleMock();
  const service = new AuthService(
    prisma,
    inviteCodes,
    analytics,
    new AuditService(prisma),
    makeVerifierMock(false),
    makeVerifierMock(true),
    throttle,
  );
  return { service, inviteCodes, analytics, throttle };
}

// `create_account` is googleAuth's sixth argument. The spec reaches it through
// a widened signature so the same file compiles before the change (five
// parameters) and after it (six).
type GoogleAuthArgs = Parameters<AuthService['googleAuth']>;
type GoogleAuthWithCheck = (...args: [...GoogleAuthArgs, createAccount?: boolean]) => Promise<any>;
const googleAuth = (service: AuthService): GoogleAuthWithCheck => service.googleAuth.bind(service);

const googleSupaUser = (id: string, email: string, extra: Record<string, unknown> = {}) => ({
  id,
  email,
  email_confirmed_at: '2026-12-20T00:00:00Z',
  app_metadata: { provider: 'google', providers: ['google'] },
  user_metadata: { full_name: 'G User' },
  identities: [{ provider: 'google', identity_data: { email_verified: true } }],
  ...extra,
});

function withAdmin(service: AuthService, supaUser: any, error: any = null) {
  const getUser = jest.fn(async () => ({ data: { user: error ? null : supaUser }, error }));
  asRecord(service).supabaseAdmin = { auth: { getUser } };
  return getUser;
}

// W1: nothing written, nothing sent, no slot, no attach (all measured at 0).
function expectNothingDone(prisma: any, deps: { analytics: any; throttle: any; inviteCodes: any }) {
  expect(prisma.user.create).not.toHaveBeenCalled();
  expect(prisma.user.update).not.toHaveBeenCalled();
  expect(prisma.$transaction).not.toHaveBeenCalled();
  expect(prisma.coachSubscription.upsert).not.toHaveBeenCalled();
  expect(prisma.coachProfile.create).not.toHaveBeenCalled();
  expect(prisma.auditLog.create).not.toHaveBeenCalled();
  expect(prisma._users).toHaveLength(0);
  expect(prisma._audits).toHaveLength(0);
  expect(deps.analytics.capture).not.toHaveBeenCalled();
  expect(deps.throttle.consumeOAuthCoachSignupSlot).not.toHaveBeenCalled();
  expect(deps.inviteCodes.attachUserToCoachByCode).not.toHaveBeenCalled();
}

const W1_ANSWER = { access_token: 'tok', is_new_user: false, account_exists: false };

beforeEach(() => {
  hooks().__supaAdminDeleteUser = jest.fn(async () => ({ data: {}, error: null }));
  hooks().__supaAdminGetUserById = jest.fn(async (id: string) => ({
    data: { user: { id } },
    error: null,
  }));
  delete process.env.SIGNUP_ROLE_CHOICE_ENABLED;
});

describe('GOOGLE-SIGNIN-DIRECT-BE: POST /auth/google with create_account false (W1, no account)', () => {
  // t1 x3
  it.each([
    ['no intended_role', undefined],
    ['intended_role client', 'client' as const],
    ['intended_role coach', 'coach' as const],
  ])(
    't1 (%s): answers account_exists false with no user, and creates, sends and takes nothing',
    async (_label, intendedRole) => {
      const prisma = buildPrisma();
      const deps = buildService(prisma);
      withAdmin(deps.service, googleSupaUser('sup-new', 'new@example.test'));
      const res = await googleAuth(deps.service)(
        'tok',
        undefined,
        intendedRole,
        { ip: '7.7.7.7', userAgent: 'android', throttleIp: '7.7.7.7' },
        undefined,
        false,
      );
      expect(res).toEqual(W1_ANSWER);
      expect(res).not.toHaveProperty('user');
      expectNothingDone(prisma, deps);
    },
  );

  // t5
  it('t5: an invite_code with create_account false attaches nothing and creates nothing', async () => {
    const prisma = buildPrisma();
    const deps = buildService(prisma);
    withAdmin(deps.service, googleSupaUser('sup-inv', 'inv@example.test'));
    const res = await googleAuth(deps.service)('tok', 'GP-CLIENT1', undefined, {}, 'v1', false);
    expect(res).toEqual(W1_ANSWER);
    expectNothingDone(prisma, deps);
  });
});

describe('GOOGLE-SIGNIN-DIRECT-BE: create_account false and an account exists (W2)', () => {
  // t2a
  it('t2a: a row matched by supabase_id signs in as today, plus account_exists true', async () => {
    const existing = {
      id: 'u-g',
      supabase_id: 'sup-g',
      email: 'g@example.test',
      name: 'G',
      role: 'student',
      coach_id: 'coach-1',
    };
    const prisma = buildPrisma({ users: [{ ...existing }] });
    const deps = buildService(prisma);
    withAdmin(deps.service, googleSupaUser('sup-g', 'g@example.test'));
    const res = await googleAuth(deps.service)('tok', undefined, undefined, {}, undefined, false);
    expect(res).toEqual({
      access_token: 'tok',
      is_new_user: false,
      invite_attached: false,
      account_exists: true,
      // SIGNIN-PROFILE-BE: the answer carries the saved profile (none here).
      user: {
        id: 'u-g',
        email: 'g@example.test',
        name: 'G',
        role: 'student',
        coach_id: 'coach-1',
        profile: null,
      },
    });
    expect(prisma.user.create).not.toHaveBeenCalled();
    expect(prisma.user.update).not.toHaveBeenCalled();
    expect(prisma._users[0]).toEqual(existing);
  });

  // t2b
  it('t2b: a legacy email row (supabase_id null) is linked as today, plus account_exists true', async () => {
    const prisma = buildPrisma({
      users: [
        {
          id: 'u-e',
          supabase_id: null,
          email: 'e@example.test',
          name: 'E',
          role: 'student',
          coach_id: null,
        },
      ],
    });
    const deps = buildService(prisma);
    withAdmin(deps.service, googleSupaUser('sup-e', 'E@Example.test'));
    const res = await googleAuth(deps.service)('tok', undefined, undefined, {}, undefined, false);
    expect(res).toMatchObject({
      access_token: 'tok',
      is_new_user: false,
      account_exists: true,
      user: { id: 'u-e', email: 'e@example.test', role: 'student' },
    });
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: 'u-e' },
      data: { supabase_id: 'sup-e' },
    });
    expect(prisma.user.create).not.toHaveBeenCalled();
    expect(deps.analytics.capture).not.toHaveBeenCalled();
  });

  // t2c
  it('t2c: an unverified Google email with no row is still 401 with create_account false', async () => {
    const prisma = buildPrisma();
    const deps = buildService(prisma);
    withAdmin(
      deps.service,
      googleSupaUser('sup-unv', 'unv@example.test', {
        email_confirmed_at: null,
        identities: [{ provider: 'google', identity_data: { email_verified: false } }],
      }),
    );
    await expect(
      googleAuth(deps.service)('tok', undefined, undefined, {}, undefined, false),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expectNothingDone(prisma, deps);
  });

  // t2d
  it('t2d: an email held by another supabase_id is still 401 with create_account false', async () => {
    const existing = {
      id: 'u-j',
      supabase_id: 'sup-j-email',
      email: 'j@example.test',
      name: 'J',
      role: 'student',
      coach_id: null,
    };
    const prisma = buildPrisma({ users: [{ ...existing }] });
    const deps = buildService(prisma);
    withAdmin(deps.service, googleSupaUser('sup-j-google', 'J@example.test'));
    await expect(
      googleAuth(deps.service)('tok', undefined, undefined, {}, undefined, false),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(prisma._users).toEqual([existing]);
    expect(prisma.user.create).not.toHaveBeenCalled();
    expect(prisma.user.update).not.toHaveBeenCalled();
  });
});

describe('GOOGLE-SIGNIN-DIRECT-BE: create_account omitted or true (U1, today)', () => {
  // t3 x3. The null row is LS-1296-1 C1 / LO-1296-1 C1 (SIGNIN-PROFILE-BE
  // part 2): the pipe lets `create_account: null` through (t7 accept), and the
  // service treats it as omitted, never as the check.
  it.each([
    ['omitted', undefined],
    ['true', true],
    ['null', null],
  ])(
    't3 (%s): a new Google account is created exactly as today, with no account_exists key',
    async (_label, createAccount) => {
      const prisma = buildPrisma();
      const deps = buildService(prisma);
      withAdmin(deps.service, googleSupaUser('sup-t3', 't3@example.test'));
      const res = await googleAuth(deps.service)(
        'tok',
        undefined,
        undefined,
        {},
        undefined,
        createAccount as boolean | undefined,
      );
      expect(res).toEqual({
        access_token: 'tok',
        is_new_user: true,
        invite_attached: false,
        user: {
          id: 'u-1',
          email: 't3@example.test',
          name: 'G User',
          role: 'student',
          coach_id: null,
          // SIGNIN-PROFILE-BE: a new account has no saved profile yet.
          profile: null,
        },
      });
      expect(prisma.user.create).toHaveBeenCalledWith({
        data: { supabase_id: 'sup-t3', email: 't3@example.test', name: 'G User', role: 'student' },
      });
      expect(deps.analytics.capture).toHaveBeenCalledTimes(1);
    },
  );

  // t3c (LS-1296-1 C1 / LO-1296-1 C1, SIGNIN-PROFILE-BE part 2): the same
  // through the controller. A body with `create_account: null` gives the
  // answer, the writes and the event of a body without the field.
  it('t3c: create_account null through the controller is the same as omitted', async () => {
    const throughController = async (body: Record<string, unknown>) => {
      const prisma = buildPrisma();
      const deps = buildService(prisma);
      withAdmin(deps.service, googleSupaUser('sup-t3c', 't3c@example.test'));
      const loginThrottleReset: any = {
        resetLoginCounters: jest.fn(),
        clearAccountFailures: jest.fn(),
      };
      const controller = new AuthController(deps.service, {} as any, loginThrottleReset);
      const req: any = {
        ip: '203.0.113.9',
        headers: { 'user-agent': 'growth-mobile/1.0' },
        socket: { remoteAddress: '203.0.113.9' },
      };
      const res = await controller.googleAuth(body as unknown as GoogleAuthDto, req);
      return { res, prisma, deps };
    };
    const omitted = await throughController({ token: 'tok' });
    const asNull = await throughController({ token: 'tok', create_account: null });
    expect(asNull.res).toEqual(omitted.res);
    expect(asNull.res).toMatchObject({ is_new_user: true, user: { email: 't3c@example.test' } });
    expect(asNull.res).not.toHaveProperty('account_exists');
    expect(asNull.prisma._users).toEqual(omitted.prisma._users);
    expect(asNull.prisma.user.create.mock.calls).toEqual(omitted.prisma.user.create.mock.calls);
    expect(asNull.deps.analytics.capture.mock.calls).toEqual(
      omitted.deps.analytics.capture.mock.calls,
    );
  });

  // t4 x2
  it('t4a: a token that is not from Google is 401 with create_account false', async () => {
    const prisma = buildPrisma();
    const deps = buildService(prisma);
    withAdmin(
      deps.service,
      googleSupaUser('sup-pw', 'pw@example.test', {
        app_metadata: { provider: 'email', providers: ['email'] },
        identities: [{ provider: 'email' }],
      }),
    );
    await expect(
      googleAuth(deps.service)('tok', undefined, undefined, {}, undefined, false),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expectNothingDone(prisma, deps);
  });

  it('t4b: an invalid token is 401 with create_account false', async () => {
    const prisma = buildPrisma();
    const deps = buildService(prisma);
    withAdmin(deps.service, null, { message: 'invalid JWT' });
    await expect(
      googleAuth(deps.service)('bad-token', undefined, undefined, {}, undefined, false),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expectNothingDone(prisma, deps);
  });
});

describe('GOOGLE-SIGNIN-DIRECT-BE: controller, policy and request body', () => {
  // t1c
  it('t1c: the controller passes body.create_account to googleAuth as the sixth argument', async () => {
    const auth: any = { googleAuth: jest.fn(async () => W1_ANSWER) };
    const loginThrottleReset: any = {
      resetLoginCounters: jest.fn(),
      clearAccountFailures: jest.fn(),
    };
    const controller = new AuthController(auth, {} as any, loginThrottleReset);
    const req: any = {
      ip: '203.0.113.9',
      headers: { 'user-agent': 'growth-mobile/1.0' },
      socket: { remoteAddress: '203.0.113.9' },
    };
    const body = { token: 'google-token-123', create_account: false } as GoogleAuthDto;
    await controller.googleAuth(body, req);
    expect(auth.googleAuth).toHaveBeenCalledWith(
      'google-token-123',
      undefined,
      undefined,
      expect.objectContaining({ ip: '203.0.113.9', userAgent: 'growth-mobile/1.0' }),
      undefined,
      false,
    );
  });

  // t6
  it('t6: GET /auth/signup-policy advertises provider_account_check true', () => {
    const { service } = buildService(buildPrisma());
    expect(service.getSignupPolicy()).toMatchObject({ provider_account_check: true });
  });

  // t7: the global pipe of src/main.ts (no implicit conversion).
  const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
  const transform = (body: Record<string, unknown>) =>
    pipe.transform(body, { type: 'body', metatype: GoogleAuthDto });

  it.each([[true], [false], [null]])(
    't7 accept: create_account %p passes the pipe',
    async (value) => {
      const out: any = await transform({ token: 'google-token-123', create_account: value });
      expect(out.create_account).toBe(value);
    },
  );

  it.each([['false'], [0], [1], ['true']])(
    't7 reject: create_account %p is a 400',
    async (value) => {
      await expect(
        transform({ token: 'google-token-123', create_account: value }),
      ).rejects.toBeInstanceOf(BadRequestException);
    },
  );
});
