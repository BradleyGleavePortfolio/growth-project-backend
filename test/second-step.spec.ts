import { Reflector } from '@nestjs/core';
import { AuthController } from '../src/auth/auth.controller';
import { JwtAuthGuard } from '../src/auth/auth.guard';
import { AuthService } from '../src/auth/auth.service';
import { resetSecondStepForTests } from '../src/auth/second-step';
import { CoachController } from '../src/coach/coach.controller';
import { BuyerPasswordService } from '../src/storefront/buyer-password.service';

// TWO-STEP-BE: a second step at sign-in for a coach who switches it on. Every token, id and address here is made up; the
// sign-in provider is a double, nothing leaves the test.

const supa = {
  listFactors: jest.fn(),
  signOut: jest.fn(),
  getUser: jest.fn(),
  generateLink: jest.fn(),
  verifyOtp: jest.fn(),
  updateUserById: jest.fn(),
  signInWithPassword: jest.fn(),
  signInWithIdToken: jest.fn(),
};
const asked =
  (name: keyof typeof supa) =>
  (...args: unknown[]) =>
    supa[name](...args);
jest.mock('@supabase/supabase-js', () => ({
  GoTrueAdminApi: class {
    mfa = { listFactors: asked('listFactors') };
  },
  createClient: () => ({
    auth: {
      admin: {
        signOut: asked('signOut'),
        generateLink: asked('generateLink'),
        updateUserById: asked('updateUserById'),
      },
      getUser: asked('getUser'),
      verifyOtp: asked('verifyOtp'),
      signInWithPassword: asked('signInWithPassword'),
      signInWithIdToken: asked('signInWithIdToken'),
    },
  }),
}));

const SUB = '11111111-1111-4111-8111-111111111111';
/** A made-up token that says how far its session got. Not signed: the verifier is a double. */
const token = (aal?: 'aal1' | 'aal2', more: object = {}) =>
  `h.${Buffer.from(JSON.stringify({ sub: SUB, aal, ...more })).toString('base64url')}.made-up`;
const claimsOf = (t: string) => JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString());
const VERIFIED = {
  data: { factors: [{ id: 'f1', factor_type: 'totp', status: 'verified' }] },
  error: null,
};
const NONE = { data: { factors: [] }, error: null };
const SILENT = {
  data: null,
  error: { name: 'AuthRetryableFetchError', status: 0, message: 'no answer' },
};

function world(row: Record<string, unknown> = {}) {
  const user: Record<string, any> = {
    id: 'coach-1',
    supabase_id: SUB,
    email: 'coach@example.test',
    name: 'Coach One',
    role: 'coach',
    coach_id: null,
    deleted_at: null,
    deletion_scheduled_at: null,
    second_step_on: true,
    ...row,
  };
  const reads = jest.fn();
  const prisma: any = {
    user: {
      findUnique: jest.fn(async (args: any) => {
        reads();
        return {
          ...user,
          ...(args?.include?.profile || args?.select?.profile ? { profile: null } : {}),
        };
      }),
      updateMany: jest.fn(async ({ data }: any) => {
        Object.assign(user, data);
        return { count: 1 };
      }),
      update: jest.fn(async ({ data }: any) => Object.assign(user, data)),
    },
    userProfile: { findUnique: jest.fn(async () => ({ date_of_birth: new Date('1990-01-01') })) },
  };
  const audit = { write: jest.fn(async (_row: any) => undefined) };
  const invites = { attachUserToCoachByCode: jest.fn() };
  const apple = {
    isConfigured: () => true,
    verify: async () => ({ email: user.email, sub: 'apple-made-up' }),
  };
  const service = new AuthService(
    prisma,
    invites as any,
    { capture: jest.fn() } as any,
    audit as any,
    apple as any,
    {} as any,
  );
  const controller = new AuthController(service, {} as any, {} as any);
  const guard = new JwtAuthGuard(
    prisma,
    { verify: async (t: string) => claimsOf(t) } as any,
    new Reflector(),
    { emit: jest.fn() } as any,
  );
  const enter = async (
    t: string,
    cls: any = CoachController,
    handler: any = CoachController.prototype.getClients,
  ) => {
    const req: any = { headers: { authorization: `Bearer ${t}` } };
    const outcome = await guard
      .canActivate({
        switchToHttp: () => ({ getRequest: () => req }),
        getHandler: () => handler,
        getClass: () => cls,
      } as any)
      .catch((e: unknown) => e);
    return { outcome, req };
  };
  return { user, prisma, audit, invites, service, controller, guard, enter, reads };
}

const bodyOf = async (p: Promise<unknown>) => {
  const err: any = await p.then(
    (ok) => {
      throw new Error(`not refused: ${JSON.stringify(ok)}`);
    },
    (e) => e,
  );
  if (!err.getResponse) throw err;
  return { status: err.getStatus(), code: err.getResponse().code };
};
const coded = (outcome: any) => ({
  status: outcome.getStatus?.(),
  code: outcome.getResponse?.().code,
});
const ASKED_401 = { status: 401, code: 'SECOND_STEP_REQUIRED' };

beforeEach(() => {
  process.env.SECOND_STEP_ENABLED = 'true';
  process.env.SUPABASE_URL = 'https://made-up.example.test';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'made-up-service-key';
  resetSecondStepForTests();
  Object.values(supa).forEach((f) => f.mockReset());
  supa.listFactors.mockResolvedValue(VERIFIED);
  supa.signOut.mockResolvedValue({ data: null, error: null });
  supa.signInWithPassword.mockImplementation(async () => ({
    data: {
      user: { id: SUB },
      session: { access_token: token('aal1'), refresh_token: 'made-up-r' },
    },
    error: null,
  }));
  supa.signInWithIdToken.mockImplementation(async () => ({
    data: {
      user: { id: SUB, email: 'coach@example.test' },
      session: { access_token: token('aal1'), refresh_token: 'made-up-r' },
    },
    error: null,
  }));
  supa.getUser.mockImplementation(async () => ({
    data: { user: { id: SUB, email: 'coach@example.test', app_metadata: { provider: 'google' } } },
    error: null,
  }));
});
afterEach(() => {
  delete process.env.SECOND_STEP_ENABLED;
  jest.restoreAllMocks();
});

describe('every signed-in route (JwtAuthGuard)', () => {
  it('on: refuses a token of the first step, also one that does not say', async () => {
    const w = world();
    for (const t of [token('aal1'), token(undefined)]) {
      const { outcome, req } = await w.enter(t);
      expect(coded(outcome)).toEqual(ASKED_401);
      expect(req.user).toBeUndefined();
    }
  });

  it('on: refuses it also on the route that calls a deletion off', async () => {
    const w = world({ deletion_scheduled_at: new Date() });
    expect(coded((await w.enter(token('aal1'))).outcome)).toEqual(ASKED_401);
  });

  it('on: a token that passed the step goes through and Supabase is not asked', async () => {
    const w = world();
    expect((await w.enter(token('aal2'))).outcome).toBe(true);
    expect(supa.listFactors).not.toHaveBeenCalled();
  });

  it.each([
    ['a coach with it off', { second_step_on: false }, 'true'],
    ['a client', { second_step_on: false, role: 'student' }, 'true'],
    ['the switch off', {}, undefined],
  ])('%s: in as before, one read of the user, Supabase not asked', async (_n, row, flag) => {
    if (flag) process.env.SECOND_STEP_ENABLED = flag;
    else delete process.env.SECOND_STEP_ENABLED;
    const w = world(row);
    expect((await w.enter(token('aal1'))).outcome).toBe(true);
    expect(w.reads).toHaveBeenCalledTimes(1);
    expect(w.prisma.user.updateMany).not.toHaveBeenCalled();
    expect(supa.listFactors).not.toHaveBeenCalled();
  });

  it('keeps "the step is there" for 60 seconds, then asks again and lets a removed step in', async () => {
    const w = world();
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    await w.enter(token('aal1'));
    supa.listFactors.mockResolvedValue(NONE);
    now.mockReturnValue(1_059_000);
    expect(coded((await w.enter(token('aal1'))).outcome)).toEqual(ASKED_401);
    expect(supa.listFactors).toHaveBeenCalledTimes(1);
    now.mockReturnValue(1_060_001);
    const { outcome, req } = await w.enter(token('aal1'));
    expect(outcome).toBe(true);
    expect(w.user.second_step_on).toBe(false);
    expect(req.user.second_step_on).toBe(false);
  });

  it('a step that was begun and never checked is no step', async () => {
    supa.listFactors.mockResolvedValue({
      data: { factors: [{ status: 'unverified' }] },
      error: null,
    });
    expect((await world().enter(token('aal1'))).outcome).toBe(true);
  });

  it.each([
    ['an error', () => supa.listFactors.mockResolvedValue(SILENT)],
    ['a crash', () => supa.listFactors.mockRejectedValue(new Error('made up'))],
    [
      'an answer of another shape',
      () => supa.listFactors.mockResolvedValue({ data: { factors: { a: 1 } }, error: null }),
    ],
  ])(
    'Supabase silent (%s): refused, the setting stays, nothing is remembered',
    async (_n, arrange) => {
      arrange();
      const w = world();
      expect(coded((await w.enter(token('aal1'))).outcome)).toEqual(ASKED_401);
      expect((await w.enter(token('aal2'))).outcome).toBe(true);
      expect(w.user.second_step_on).toBe(true);
      supa.listFactors.mockResolvedValue(NONE);
      expect((await w.enter(token('aal1'))).outcome).toBe(true);
    },
  );
});

describe('sign-in', () => {
  const NEW_APP = { headers: { 'x-second-step': '1' } } as any;
  const OLD_APP = { headers: {} } as any;
  const LOGIN = { email: 'coach@example.test', password: 'made-up-password' } as any;
  const ways: Array<[string, (w: ReturnType<typeof world>, req: any) => Promise<any>]> = [
    ['email', (w, req) => w.controller.login(LOGIN, req)],
    ['google', (w, req) => w.controller.googleAuth({ token: token('aal1') } as any, req)],
    [
      'apple',
      (w, req) =>
        w.controller.appleAuth(
          { identity_token: 'made-up', token: 'made-up', invite_code: 'TGP-MADEUP' } as any,
          req,
        ),
    ],
  ];

  it.each(ways)(
    '%s, new app, on: asks for the digits and tells nothing about the person',
    async (name, go) => {
      const w = world();
      expect(await go(w, NEW_APP)).toEqual({
        second_step_required: true,
        access_token: token('aal1'),
        ...(name === 'google' ? {} : { refresh_token: 'made-up-r' }),
      });
      expect(supa.signOut).not.toHaveBeenCalled();
      expect(w.invites.attachUserToCoachByCode).not.toHaveBeenCalled();
    },
  );

  it.each(ways)('%s, old app, on: 403, no token, the session is ended', async (_name, go) => {
    const w = world();
    expect(await bodyOf(go(w, OLD_APP))).toEqual({ status: 403, code: 'SECOND_STEP_APP_UPDATE' });
    expect(supa.signOut).toHaveBeenCalledWith(token('aal1'), 'local');
  });

  it.each(ways)(
    '%s, off, or the switch off: the same answer with and without the header',
    async (_name, go) => {
      const off = world({ second_step_on: false });
      const plain = await go(off, OLD_APP);
      expect(plain.user.id).toBe('coach-1');
      expect(plain).not.toHaveProperty('second_step_required');
      expect(await go(off, NEW_APP)).toEqual(plain);
      delete process.env.SECOND_STEP_ENABLED;
      expect(await go(world(), OLD_APP)).toEqual(plain);
      expect(supa.listFactors).not.toHaveBeenCalled();
    },
  );

  it.each(ways)('%s: the step is gone at Supabase, so the person is in', async (_name, go) => {
    supa.listFactors.mockResolvedValue(NONE);
    const w = world();
    expect((await go(w, OLD_APP)).user.id).toBe('coach-1');
    expect(w.user.second_step_on).toBe(false);
  });

  it('google with a token that passed the step: the whole answer', async () => {
    const res: any = await world().controller.googleAuth({ token: token('aal2') } as any, OLD_APP);
    expect(res.user.id).toBe('coach-1');
  });

  it('the browser extension cannot ask, so its sign-in and its pairing are refused', async () => {
    const w = world();
    expect(await bodyOf(w.controller.extensionLogin(LOGIN, NEW_APP))).toEqual({
      status: 403,
      code: 'SECOND_STEP_APP_UPDATE',
    });
    expect(await bodyOf(w.service.mintExtensionSessionForCoach('coach-1'))).toEqual({
      status: 400,
      code: 'invalid',
    });
    expect(supa.generateLink).not.toHaveBeenCalled();
  });

  it('refused also when ending the session fails; no token or password in a log line or an audit row', async () => {
    const lines: unknown[] = [];
    const w = world();
    for (const level of ['log', 'warn', 'error', 'debug'] as const)
      jest
        .spyOn((w.service as any).logger, level)
        .mockImplementation((...a: unknown[]) => void lines.push(a));
    supa.signOut.mockRejectedValue(new Error('made up'));
    expect((await bodyOf(w.controller.login(LOGIN, OLD_APP))).status).toBe(403);
    await w.controller.login(LOGIN, NEW_APP);
    const said = JSON.stringify([lines, w.audit.write.mock.calls]);
    expect(said).toContain('second_step');
    for (const secret of [token('aal1'), 'made-up-r', LOGIN.password])
      expect(said).not.toContain(secret);
  });
});

describe('/auth/second-step', () => {
  const req = (w: ReturnType<typeof world>, passed: boolean): any => ({
    user: w.user,
    second_step_passed: passed,
    headers: {},
  });

  it('GET: a coach may see the row; a client or the switch off may not; no read', async () => {
    const coach = world({ second_step_on: false });
    expect(coach.controller.getSecondStep(req(coach, false))).toEqual({
      available: true,
      on: false,
    });
    const client = world({ role: 'student', second_step_on: false });
    expect(client.controller.getSecondStep(req(client, false))).toEqual({
      available: false,
      on: false,
    });
    delete process.env.SECOND_STEP_ENABLED;
    expect(coach.controller.getSecondStep(req(coach, false))).toEqual({
      available: false,
      on: false,
    });
    expect(coach.reads).not.toHaveBeenCalled();
  });

  it('POST: on when Supabase says so and the token passed the step; the guard carries that over', async () => {
    const w = world({ second_step_on: false });
    const { req: entered } = await w.enter(token('aal2'));
    expect(entered.second_step_passed).toBe(true);
    expect(await w.controller.syncSecondStep(entered)).toEqual({ available: true, on: true });
    expect(w.user.second_step_on).toBe(true);
    expect(supa.listFactors).toHaveBeenCalledWith({ userId: SUB });
  });

  it('POST: off when Supabase has none, at once, whatever was remembered', async () => {
    const w = world();
    await w.enter(token('aal1'));
    supa.listFactors.mockResolvedValue(NONE);
    expect(await w.controller.syncSecondStep(req(w, true))).toEqual({ available: true, on: false });
    expect(w.user.second_step_on).toBe(false);
  });

  it.each([
    [
      'a token of the first step',
      { second_step_on: false },
      false,
      VERIFIED,
      'true',
      409,
      'SECOND_STEP_CODE_NEEDED',
    ],
    [
      'a client',
      { second_step_on: false, role: 'student' },
      true,
      VERIFIED,
      'true',
      403,
      'SECOND_STEP_NOT_AVAILABLE',
    ],
    [
      'the switch off',
      { second_step_on: false },
      true,
      VERIFIED,
      'false',
      403,
      'SECOND_STEP_NOT_AVAILABLE',
    ],
    [
      'Supabase silent',
      { second_step_on: true },
      true,
      SILENT,
      'true',
      503,
      'SECOND_STEP_NO_ANSWER',
    ],
  ])('POST: %s changes nothing', async (_n, row, passed, answer, flag, status, code) => {
    process.env.SECOND_STEP_ENABLED = flag as string;
    supa.listFactors.mockResolvedValue(answer);
    const w = world(row as any);
    expect(await bodyOf(w.controller.syncSecondStep(req(w, passed as boolean)))).toEqual({
      status,
      code,
    });
    expect(w.user.second_step_on).toBe((row as any).second_step_on);
  });
});

describe('the password link of a guest purchase', () => {
  const link = (aal: 'aal1' | 'aal2') =>
    token(aal, { session_id: `s-${aal}`, amr: [{ method: 'otp' }] });
  const service = () =>
    new BuyerPasswordService({
      getClient: () => ({
        auth: {
          getUser: asked('getUser'),
          admin: { updateUserById: asked('updateUserById'), signOut: asked('signOut') },
        },
      }),
    } as any);

  it('sets no new password for an account with a second step until the step is passed', async () => {
    supa.updateUserById.mockResolvedValue({ data: {}, error: null });
    supa.getUser.mockResolvedValue({
      data: {
        user: {
          id: SUB,
          user_metadata: { source: 'guest_checkout' },
          factors: VERIFIED.data.factors,
        },
      },
      error: null,
    });
    await expect(service().setPassword(link('aal1'), 'Made-up-pass-1')).rejects.toMatchObject({
      status: 401,
    });
    expect(supa.updateUserById).not.toHaveBeenCalled();
    expect(await service().setPassword(link('aal2'), 'Made-up-pass-1')).toEqual({ saved: true });
  });
});
