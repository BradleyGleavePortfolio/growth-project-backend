import { AuditService } from '../src/audit/audit.service';
import {
  AuthService,
  mintSignupAttemptMarker,
  SIGNUP_ATTEMPT_METADATA_KEY,
} from '../src/auth/auth.service';
import { CoachConsultationService } from '../src/coach/consultation/coach-consultation.service';
import { isAddressName } from '../src/common/person-name';

// NAME-SOURCE-BE (#ALM-E132, #ALM-E143, ledger ctx#559): the server never saves an email address, or the
// address's part before the at sign, as a person's name. User.name is shown to other people (chat pushes,
// member lists, wins, the coach's client list, emails), so a saved address leaks to them.
//
// The rules pinned here, for Google, Apple (the phone's full_name) and Apple (the identity's full_name):
//   (a) a new account with no real provider name saves '' (no real name): nothing sent, spaces only, an address,
//       text holding an address, or the address's first part;
//   (b) a real provider name is saved, trimmed;
//   (c) a returning sign-in that brings a real name saves it over a name that is not one ('', the address in any
//       case, its first part), by supabase id and by the email link;
//   (d) a real saved name is never overwritten, and a sign-in that brings no real name writes no name;
//   (e) the adoption of an unfinished email sign-up follows (a) and (b);
//   (f) the answer's `user.name` is the saved name, '' included;
//   (g) an email sign-up, with or without a code, and a coach's setup follow (a) and (b) for the name typed.

const hooks = (): any => globalThis;

jest.mock('@supabase/supabase-js', () => ({
  ...jest.requireActual('@supabase/supabase-js'),
  createClient: jest.fn(() => ({
    auth: {
      signInWithIdToken: (...args: any[]) => hooks().__nsIdToken(...args),
      signUp: (...args: any[]) => hooks().__nsSignUp(...args),
      signInWithPassword: (...args: any[]) => hooks().__nsPassword(...args),
      getUser: (...args: any[]) => hooks().__nsGetUser(...args),
    },
  })),
}));

const EMAIL = 'jo.smith@example.test';
const FIRST_PART = 'jo.smith';
const SUPA = 'sup-1';
const APPLE_RELAY_HOST = 'privaterelay.appleid.com';

function build(seed: any[] = []) {
  const users: any[] = seed.map((u) => ({ role: 'student', coach_id: null, ...u }));
  const find = (where: any) =>
    users.find((u) =>
      Object.entries(where ?? {}).every(([k, v]: [string, any]) =>
        v && typeof v === 'object'
          ? String(u[k]).toLowerCase() === String(v.equals).toLowerCase()
          : u[k] === v,
      ),
    );
  const read = jest.fn(async ({ where }: any) => {
    const row = find(where);
    return row ? { ...row, profile: null } : null;
  });
  const prisma: any = {
    user: {
      findUnique: read,
      findFirst: read,
      create: jest.fn(async ({ data }: any) => {
        const row = { id: `u-${users.length + 1}`, coach_id: null, ...data };
        users.push(row);
        return { ...row };
      }),
      update: jest.fn(async ({ where, data }: any) => ({ ...Object.assign(find(where), data) })),
    },
    auditLog: { create: jest.fn(async ({ data }: any) => ({ id: 'al-1', ...data })) },
  };
  const verifier: any = {
    isConfigured: () => true,
    getAudiences: () => ['com.growthproject.app'],
    verify: jest.fn(async () => ({ sub: 'apple-1', email: EMAIL })),
  };
  const analytics: any = { capture: jest.fn(), identify: jest.fn() };
  const service = new AuthService(
    prisma,
    {} as any,
    analytics,
    new AuditService(prisma),
    verifier,
    verifier,
  );
  return { users, prisma, service, verifier };
}
type Deps = ReturnType<typeof build>;
type SignIn = (deps: Deps, name: unknown, email?: string) => Promise<any>;

const google: SignIn = (deps, name, email = EMAIL) => {
  const user = {
    id: SUPA,
    email,
    email_confirmed_at: '2026-12-21T00:00:00Z',
    app_metadata: { provider: 'google', providers: ['google'] },
    user_metadata: name === undefined ? {} : { full_name: name },
    identities: [{ provider: 'google', identity_data: { email_verified: true } }],
  };
  const service: any = deps.service;
  service.supabaseAdmin = { auth: { getUser: async () => ({ data: { user }, error: null }) } };
  return deps.service.googleAuth('g-tok');
};
const appleWith = (deps: Deps, email: string, body?: any, meta?: unknown) => {
  deps.verifier.verify.mockResolvedValue({ sub: 'apple-1', email });
  hooks().__nsIdToken = async () => ({
    data: {
      session: { access_token: 'a', refresh_token: 'r' },
      user: { id: SUPA, email, user_metadata: meta === undefined ? {} : { full_name: meta } },
    },
    error: null,
  });
  return deps.service.appleAuth('apple-tok', body);
};
const appleBody: SignIn = (deps, name, email = EMAIL) => appleWith(deps, email, name);
const appleIdentity: SignIn = (deps, name, email = EMAIL) =>
  appleWith(deps, email, undefined, name);

const ROUTES: Array<[string, SignIn]> = [
  ['Google', google],
  ['Apple, name from the phone', appleBody],
  ['Apple, name from the identity', appleIdentity],
];
const NO_REAL_NAME: Array<[string, unknown]> = [
  ['nothing', undefined],
  ['an empty name', ''],
  ['spaces only', '   '],
  ['the address', EMAIL],
  ['the address in capitals, padded', ` ${EMAIL.toUpperCase()} `],
  ['another address', 'someone.else@example.test'],
  ['text holding an address', `Jo (${EMAIL})`],
  ["the address's first part", FIRST_PART],
];

describe.each(ROUTES)('NAME-SOURCE-BE: a new account from %s', (_route, signIn) => {
  it.each(NO_REAL_NAME)('(a) sent %s: no name is saved', async (_label, sent) => {
    const deps = build();
    const out = await signIn(deps, sent);
    expect(out.is_new_user).toBe(true);
    expect(deps.users).toHaveLength(1);
    expect(deps.users[0].name).toBe('');
    // (f) the key stays, and the address is still the account's email.
    expect(out.user).toMatchObject({ name: '', email: EMAIL });
  });

  it.each([
    ['as it is', 'Jo Smith', 'Jo Smith'],
    ['trimmed', '  Jo Smith ', 'Jo Smith'],
    ['when it only looks like the first part', 'Jo.Smith', 'Jo.Smith'],
    ['with an at sign that is no address', 'Jo @ TGP', 'Jo @ TGP'],
  ])('(b) a real name is saved %s', async (_label, sent, saved) => {
    const deps = build();
    const out = await signIn(deps, sent);
    expect(deps.users[0].name).toBe(saved);
    expect(out.user.name).toBe(saved);
  });

  it('an Apple relay address is never a name either', async () => {
    const relay = `x7k2m9@${APPLE_RELAY_HOST}`;
    const deps = build();
    await signIn(deps, undefined, relay);
    expect(deps.users[0]).toMatchObject({ email: relay, name: '' });
  });
});

describe.each(ROUTES)('NAME-SOURCE-BE: a returning sign-in from %s', (_route, signIn) => {
  // By supabase id, or a row from before the Supabase link existed (matched by email).
  describe.each([
    ['by supabase id', SUPA],
    ['by email', null],
  ])('found %s', (_found, supabaseId) => {
    const saved = (name: string) =>
      build([{ id: 'u-1', email: EMAIL, supabase_id: supabaseId, name }]);

    it.each([
      ['an empty name', ''],
      ['the address', EMAIL],
      ['the address in another case', 'Jo.Smith@Example.test'],
      ["the address's first part", FIRST_PART],
    ])('(c) a real name is saved over %s, once', async (_label, name) => {
      const deps = saved(name);
      const out = await signIn(deps, ' Jo Smith ');
      expect(out).toMatchObject({ is_new_user: false, user: { id: 'u-1', name: 'Jo Smith' } });
      expect(deps.users[0].name).toBe('Jo Smith');
      await signIn(deps, 'Another Name');
      expect(deps.users[0].name).toBe('Jo Smith');
    });

    it('(d) a real saved name is never overwritten', async () => {
      const deps = saved('Jo Saved');
      const out = await signIn(deps, 'Jo Smith');
      expect(out.user.name).toBe('Jo Saved');
      expect(deps.users[0].name).toBe('Jo Saved');
    });

    it.each(NO_REAL_NAME)('(d) sent %s: the saved name is not written', async (_label, sent) => {
      const deps = saved(FIRST_PART);
      await signIn(deps, sent);
      for (const [args] of deps.prisma.user.update.mock.calls) {
        expect(args.data).not.toHaveProperty('name');
      }
      expect(deps.users[0].name).toBe(FIRST_PART);
    });
  });
});

describe('NAME-SOURCE-BE: the adoption of an unfinished email sign-up', () => {
  beforeAll(() => {
    process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || 'test-key';
  });
  const adopt = async (name: unknown) => {
    const deps = build();
    hooks().__nsPassword = async () => ({
      data: {
        session: { access_token: 'a', refresh_token: 'r' },
        user: {
          id: SUPA,
          email: EMAIL,
          user_metadata: {
            ...(name === undefined ? {} : { full_name: name }),
            [SIGNUP_ATTEMPT_METADATA_KEY]: mintSignupAttemptMarker(EMAIL),
          },
        },
      },
      error: null,
    });
    const out = await deps.service.login(EMAIL, 'Passw0rd!');
    expect(deps.users).toHaveLength(1);
    expect(out.user.name).toBe(deps.users[0].name);
    return deps.users[0];
  };

  it.each([...NO_REAL_NAME, ['a number', 7] as [string, unknown]])(
    '(e) the sign-up held %s: no name is saved',
    async (_label, held) => {
      expect(await adopt(held)).toMatchObject({ email: EMAIL, name: '' });
    },
  );

  it('(e) a real name is saved, trimmed', async () => {
    expect((await adopt(' Jo Smith ')).name).toBe('Jo Smith');
  });
});

// DECISION 7947519213, 5: what a person types as the name. The answer stays as it is; the phone sees
// no name on the first sign-in and asks once.
const TYPED_NO_NAME = NO_REAL_NAME.filter(([, sent]) => typeof sent === 'string' && sent !== '');

describe('NAME-SOURCE-BE: the name typed at an email sign-up', () => {
  const signUp = async (route: 'register' | 'signupWithCode', name: string, code?: string) => {
    const deps = build();
    const inviteCodes = {
      previewCode: async () => ({ valid: true }),
      attachUserToCoachByCode: async () => ({ coach_id: 'co-1' }),
    };
    Object.assign(deps.service, { inviteCodes });
    // A new Supabase user carries what the sign-up sent (the marker of this request).
    hooks().__nsSignUp = async ({ options }: any) => ({
      data: { user: { id: SUPA, identities: [{}], user_metadata: options.data } },
      error: null,
    });
    const typed = { email: EMAIL, password: 'Passw0rd!', name, invite_code: code };
    return { deps, out: await deps.service[route](typed) };
  };
  const answer = { user_id: 'u-1', email: EMAIL, role: 'student', requires_verification: true };

  describe.each([
    ['with no code, POST /auth/register', 'register', undefined],
    ['with a code, POST /auth/signup-with-code', 'signupWithCode', 'TGP-ABC2345'],
    ['with no code, POST /auth/signup-with-code', 'signupWithCode', undefined],
  ] as const)('(g) %s', (_what, route, code) => {
    it.each(TYPED_NO_NAME)(
      'typed %s: no name is saved, the answer stays',
      async (_label, typed) => {
        const { deps, out } = await signUp(route, String(typed), code);
        expect(deps.users).toEqual([expect.objectContaining({ email: EMAIL, name: '' })]);
        expect(out).toMatchObject(answer);
      },
    );

    it.each([
      ['as it is (control)', 'Jo Smith'],
      ['trimmed', ' Jo Smith '],
    ])('a real name is saved %s', async (_label, typed) => {
      const { deps, out } = await signUp(route, typed, code);
      expect(deps.users).toEqual([expect.objectContaining({ email: EMAIL, name: 'Jo Smith' })]);
      expect(out).toMatchObject(answer);
    });
  });
});

describe("NAME-SOURCE-BE: the name in a coach's setup", () => {
  /** A coach with no name, and a draft an older phone saved with `kept` as the name. */
  const finish = (kept: string, body: object = {}) => {
    const row = { name: '', email: EMAIL, profile: null };
    const draft = { step: 'K4', answers: { display_name: kept, clients_today: 'none' } };
    const update = jest.fn(async ({ data }: any) => Object.assign(row, data));
    const profile = { user_id: 'co-1', invite_code: 'GP-RS7K2Q', specialties: [] };
    const prisma: any = {
      user: { findUnique: async () => ({ ...row }), update },
      coachProfile: { update: async ({ data }: any) => ({ ...profile, ...data }) },
      coachOnboardingProgress: {
        findUnique: async () => ({ consultation_draft: draft }),
        upsert: async ({ update: data }: any) => data,
      },
      $transaction: (ops: Array<Promise<unknown>>) => Promise.all(ops),
    };
    const codes: any = { getOrCreateDefaultForCoach: async () => profile };
    const service = new CoachConsultationService(prisma, codes, { capture: jest.fn() } as any);
    return { row, update, done: service.complete('co-1', body as any) };
  };

  it.each(TYPED_NO_NAME)('(g) a draft that kept %s: not saved, asked for', async (_label, kept) => {
    const { done, update } = finish(String(kept));
    await expect(done).rejects.toMatchObject({
      status: 400,
      response: { error: 'CONSULTATION_INCOMPLETE', missing: ['display_name'] },
    });
    expect(update).not.toHaveBeenCalled();
  });

  it('(g) a real name typed over it is saved, trimmed', async () => {
    const { done, row } = finish(EMAIL, { display_name: ' Jo Smith ' });
    expect((await done).answers.display_name).toBe('Jo Smith');
    expect(row.name).toBe('Jo Smith');
  });

  it('(g) a real name in the draft is saved (control)', async () => {
    const { done, row } = finish('Jo Smith');
    expect((await done).status).toBe('complete');
    expect(row.name).toBe('Jo Smith');
  });
});

// The phone's isAddressName keeps the same table; the two rules must answer alike.
describe('NAME-SOURCE-BE: the one rule for a name that is only an address', () => {
  it.each([
    ['jo@localhost', 'jo@localhost', true],
    [' JO@LOCALHOST ', 'jo@localhost', true],
    ['jo', 'jo@localhost', true],
    ['Jo', 'jo@localhost', false],
    ['call jo@example.org', 'sam@example.org', true],
    ['Jo @ TGP', 'jo@example.org', false],
    ['jo', null, false],
    ['', 'jo@example.org', false],
  ])('%j for the account %j: %s', (name, email, answer) => {
    expect(isAddressName(name, email)).toBe(answer);
  });
});
