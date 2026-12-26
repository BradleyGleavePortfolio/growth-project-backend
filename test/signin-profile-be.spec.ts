import { AuthService } from '../src/auth/auth.service';
import { AuditService } from '../src/audit/audit.service';

// SIGNIN-PROFILE-BE (#ALM-E132, ledger ctx#559): POST /auth/google and
// POST /auth/apple answer `user.profile` the way POST /auth/login does: the
// saved UserProfile row, or null when the user has none. The phone reads
// `user.profile.onboardingCompleted` to tell that a returning client already
// finished setup, so a client who signs out and signs back in with Google or
// Apple is not sent through the setup questions again.
//
// The rules pinned here, for each provider:
//   (a) a returning user with a saved profile gets that row;
//   (b) a returning user with no profile row gets `profile: null` (the key is there);
//   (c) a brand-new user gets `profile: null`;
//   (d) after an invite code attaches, the row read after the re-read;
//   (e) a legacy row linked by email (supabase_id null) gets that user's row;
//   (f) Google `create_account: false` with no account: today's answer, byte for byte;
//   (g) Google `create_account: false` with an account: today's answer plus the profile;
//   (h) every other key of the answer is unchanged;
//   (i) one profile read, after the last write to the user row;
//   (j) the same `user` as POST /auth/login answers for the same account.
//
// The harness follows test/auth-google-account-check.spec.ts and
// test/auth-apple.spec.ts. The in-memory Prisma double answers the `profile`
// relation for `include` and `select` the way Prisma does, so the email
// sign-in and the two provider routes read the same UserProfile row.

const hooks = (): any => globalThis;
const asRecord = (obj: object): any => obj;

jest.mock('@supabase/supabase-js', () => {
  const actual = jest.requireActual('@supabase/supabase-js');
  return {
    ...actual,
    createClient: jest.fn(() => ({
      auth: {
        signInWithIdToken: (...args: any[]) => hooks().__supaSignInWithIdToken?.(...args),
        signInWithPassword: (...args: any[]) =>
          hooks().__supaSignIn
            ? hooks().__supaSignIn(...args)
            : Promise.resolve({ error: { message: 'not mocked' } }),
        getUser: jest.fn(),
        signUp: jest.fn(),
        resetPasswordForEmail: jest.fn(),
      },
    })),
  };
});

const makeInviteCodesMock = (): any => ({
  validate: jest.fn(),
  previewCode: jest.fn(async () => ({ valid: true })),
  attachUserToCoachByCode: jest.fn(),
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
  getAudiences: jest.fn(() => (configured ? ['com.growthproject.app'] : [])),
  verify: jest.fn(),
});
const makeThrottleMock = (): any => ({
  consumeOAuthCoachSignupSlot: jest.fn(async () => {}),
  resetLoginCounters: jest.fn(async () => {}),
  guardPasswordLogin: jest.fn((_email: string, attempt: () => Promise<unknown>) => attempt()),
});

// In-memory Prisma double. Reads answer fresh objects, like Prisma: `include:
// { profile: true }` adds the user's UserProfile row (or null) to the user row,
// `select` answers only the keys asked for. `userProfile` is there so a read
// straight from that table would be seen (and counted) too.
function buildPrisma(seed: { users?: any[]; userProfiles?: any[] } = {}) {
  const state: any = {
    users: (seed.users ?? []).map((u) => ({ ...u })),
    userProfiles: (seed.userProfiles ?? []).map((p) => ({ ...p })),
    coachProfiles: [],
    subs: [],
    audits: [],
  };
  let seq = 0;
  const profileOf = (userId: string) => {
    const row = state.userProfiles.find((p: any) => p.user_id === userId);
    return row ? { ...row } : null;
  };
  const shape = (row: any, args: any) => {
    if (!row) return null;
    if (args?.select) {
      const out: any = {};
      for (const key of Object.keys(args.select)) {
        if (args.select[key]) out[key] = key === 'profile' ? profileOf(row.id) : row[key];
      }
      return out;
    }
    if (args?.include?.profile) return { ...row, profile: profileOf(row.id) };
    return { ...row };
  };
  const findUser = (where: any) => {
    if (where?.id) return state.users.find((u: any) => u.id === where.id);
    if (where?.email) return state.users.find((u: any) => u.email === where.email);
    if (where?.supabase_id)
      return state.users.find((u: any) => u.supabase_id === where.supabase_id);
    return undefined;
  };
  const tables: any = {
    user: {
      findUnique: jest.fn(async (args: any) => shape(findUser(args?.where), args)),
      findFirst: jest.fn(async (args: any) => {
        const cond = args?.where?.email;
        if (cond && typeof cond === 'object' && cond.mode === 'insensitive') {
          const needle = String(cond.equals).toLowerCase();
          const row = state.users.find((u: any) => String(u.email).toLowerCase() === needle);
          return shape(row, args);
        }
        return null;
      }),
      create: jest.fn(async ({ data }: any) => {
        const row = { id: `u-${++seq}`, coach_id: null, archived_at: null, ...data };
        state.users.push(row);
        return { ...row };
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const row = state.users.find((u: any) => u.id === where.id);
        Object.assign(row, data);
        return { ...row };
      }),
    },
    userProfile: {
      findUnique: jest.fn(async ({ where }: any) => profileOf(where?.user_id)),
      findFirst: jest.fn(async ({ where }: any) => profileOf(where?.user_id)),
    },
    coachSubscription: {
      upsert: jest.fn(async ({ create }: any) => {
        const row = { id: `sub-${++seq}`, ...create };
        state.subs.push(row);
        return row;
      }),
    },
    coachProfile: {
      findUnique: jest.fn(async () => null),
      create: jest.fn(async ({ data }: any) => {
        const row = { id: `cp-${++seq}`, ...data };
        state.coachProfiles.push(row);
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
  tables.$transaction = jest.fn(async (cb: any) => cb(tables));
  Object.defineProperty(tables, '_users', { get: () => state.users });
  return tables;
}

function buildService(prisma: any) {
  const inviteCodes = makeInviteCodesMock();
  const appleVerifier = makeVerifierMock(true);
  const service = new AuthService(
    prisma,
    inviteCodes,
    makeAnalyticsMock(),
    new AuditService(prisma),
    appleVerifier,
    makeVerifierMock(true),
    makeThrottleMock(),
  );
  return { prisma, service, inviteCodes, appleVerifier };
}
type Deps = ReturnType<typeof buildService>;

// The invite double writes the coach onto the row, as the real attach does.
function attachWrites(deps: Deps, coachId: string) {
  deps.inviteCodes.attachUserToCoachByCode.mockImplementation(async (userId: string) => {
    const row = deps.prisma._users.find((u: any) => u.id === userId);
    row.coach_id = coachId;
    return { role: 'student', coach_id: coachId };
  });
}

type Who = { supabaseId: string; email: string };
type SignInOpts = { inviteCode?: string; createAccount?: boolean | null };

type Provider = {
  name: 'google' | 'apple';
  // The token keys of today's answer.
  tokens: Record<string, string>;
  // The name a brand-new account gets from this provider's identity.
  newName: (email: string) => string;
  signIn: (deps: Deps, who: Who, opts?: SignInOpts) => Promise<any>;
};

const GOOGLE: Provider = {
  name: 'google',
  tokens: { access_token: 'g-tok' },
  newName: () => 'G User',
  signIn: (deps, who, opts = {}) => {
    const supaUser = {
      id: who.supabaseId,
      email: who.email,
      email_confirmed_at: '2026-12-21T00:00:00Z',
      app_metadata: { provider: 'google', providers: ['google'] },
      user_metadata: { full_name: 'G User' },
      identities: [{ provider: 'google', identity_data: { email_verified: true } }],
    };
    asRecord(deps.service).supabaseAdmin = {
      auth: { getUser: jest.fn(async () => ({ data: { user: supaUser }, error: null })) },
    };
    // Reached through `any` so this spec compiles against main's answer
    // type (no `profile`) as well as the fixed one.
    const googleAuth: (...args: any[]) => Promise<any> = deps.service.googleAuth.bind(deps.service);
    return googleAuth('g-tok', opts.inviteCode, undefined, {}, undefined, opts.createAccount);
  },
};

const APPLE: Provider = {
  name: 'apple',
  tokens: { access_token: 'a-at', refresh_token: 'a-rt' },
  // No full name from the phone and none in the identity: no name (NAME-SOURCE-BE).
  newName: () => '',
  signIn: (deps, who, opts = {}) => {
    deps.appleVerifier.verify.mockResolvedValue({
      sub: `apple-${who.supabaseId}`,
      email: who.email,
    });
    hooks().__supaSignInWithIdToken = jest.fn(async () => ({
      data: {
        session: { access_token: 'a-at', refresh_token: 'a-rt' },
        user: { id: who.supabaseId, email: who.email, user_metadata: {} },
      },
      error: null,
    }));
    const appleAuth: (...args: any[]) => Promise<any> = deps.service.appleAuth.bind(deps.service);
    return appleAuth('apple-token', undefined, opts.inviteCode, {});
  },
};

// Another client with a saved profile is always in the table, ahead of the
// one signing in: their row must never be the answer.
const OTHER = {
  id: 'u-o',
  supabase_id: 'sup-o',
  email: 'o@example.test',
  name: 'O Client',
  role: 'student',
  coach_id: 'coach-1',
};
const OTHER_PROFILE = {
  id: 'up-o',
  user_id: 'u-o',
  onboardingCompleted: false,
  height_cm: 190,
  date_of_birth: new Date('1985-05-05T00:00:00.000Z'),
  sex: 'male',
  goal_type: 'muscle_gain',
};

const RETURNING = {
  id: 'u-r',
  supabase_id: 'sup-r',
  email: 'r@example.test',
  name: 'R Client',
  role: 'student',
  coach_id: 'coach-1',
};
const RETURNING_PROFILE = {
  id: 'up-r',
  user_id: 'u-r',
  onboardingCompleted: true,
  height_cm: 170,
  current_weight_lbs: 160,
  target_weight_lbs: 150,
  date_of_birth: new Date('1990-02-03T00:00:00.000Z'),
  sex: 'female',
  activity_level: 'moderate',
  goal_type: 'fat_loss',
  workout_experience: 'beginner',
  has_gym_membership: true,
  preferred_snacks: [],
  dietary_restrictions: [],
  equipment_access: ['dumbbell'],
  weight_unit: 'lbs',
};

// Today's (main's) `user` keys: the row's five answer fields.
const pickUser = (row: any) => ({
  id: row.id,
  email: row.email,
  name: row.name,
  role: row.role,
  coach_id: row.coach_id,
});

// Every way the code could read a profile: a user read that asks for the
// `profile` relation, or a read of the UserProfile table itself.
function profileReadOrders(prisma: any): number[] {
  const viaUser = (fn: any) =>
    fn.mock.calls
      .map((call: any[], i: number) => ({ args: call[0], order: fn.mock.invocationCallOrder[i] }))
      .filter(({ args }: any) => args?.select?.profile || args?.include?.profile)
      .map(({ order }: any) => order);
  return [
    ...viaUser(prisma.user.findUnique),
    ...viaUser(prisma.user.findFirst),
    ...prisma.userProfile.findUnique.mock.invocationCallOrder,
    ...prisma.userProfile.findFirst.mock.invocationCallOrder,
  ];
}

// The last step on the user row before the answer: its lookups, the create
// (and the coach transaction), the link or name update, the invite attach and
// the re-read after it.
function lastUserRowStep(deps: Deps): number {
  const { prisma, inviteCodes } = deps;
  const userReads = (fn: any) =>
    fn.mock.calls
      .map((call: any[], i: number) => ({ args: call[0], order: fn.mock.invocationCallOrder[i] }))
      .filter(({ args }: any) => !args?.select?.profile && !args?.include?.profile)
      .map(({ order }: any) => order);
  return Math.max(
    0,
    ...prisma.user.create.mock.invocationCallOrder,
    ...prisma.user.update.mock.invocationCallOrder,
    ...prisma.$transaction.mock.invocationCallOrder,
    ...inviteCodes.attachUserToCoachByCode.mock.invocationCallOrder,
    ...userReads(prisma.user.findUnique),
    ...userReads(prisma.user.findFirst),
  );
}

const withoutProfile = (answer: any) => {
  const { profile: _profile, ...user } = answer.user;
  return { ...answer, user };
};

// The situations every provider is run through. `main` is today's answer
// (main 954668dc), `profile` what `user.profile` must be.
type Scenario = {
  label: string;
  seed: { users: any[]; userProfiles: any[] };
  who: Who;
  opts?: SignInOpts;
  coachId?: string;
  profile: any;
  main: (p: Provider) => any;
};

const SCENARIOS: Scenario[] = [
  {
    label: '(a) returning user with a saved profile',
    seed: { users: [OTHER, RETURNING], userProfiles: [OTHER_PROFILE, RETURNING_PROFILE] },
    who: { supabaseId: 'sup-r', email: 'r@example.test' },
    profile: RETURNING_PROFILE,
    main: (p) => ({
      ...p.tokens,
      is_new_user: false,
      invite_attached: false,
      user: pickUser(RETURNING),
    }),
  },
  {
    label: '(b) returning user with no profile row',
    seed: { users: [OTHER, RETURNING], userProfiles: [OTHER_PROFILE] },
    who: { supabaseId: 'sup-r', email: 'r@example.test' },
    profile: null,
    main: (p) => ({
      ...p.tokens,
      is_new_user: false,
      invite_attached: false,
      user: pickUser(RETURNING),
    }),
  },
  {
    label: '(c) brand-new user',
    seed: { users: [OTHER], userProfiles: [OTHER_PROFILE] },
    who: { supabaseId: 'sup-n', email: 'n@example.test' },
    profile: null,
    main: (p) => ({
      ...p.tokens,
      is_new_user: true,
      invite_attached: false,
      user: {
        id: 'u-1',
        email: 'n@example.test',
        name: p.newName('n@example.test'),
        role: 'student',
        coach_id: null,
      },
    }),
  },
  {
    label: '(d) returning user whose invite code attaches',
    seed: {
      users: [OTHER, { ...RETURNING, coach_id: null }],
      userProfiles: [OTHER_PROFILE, RETURNING_PROFILE],
    },
    who: { supabaseId: 'sup-r', email: 'r@example.test' },
    opts: { inviteCode: 'TGP-ABCDEFG' },
    coachId: 'coach-9',
    profile: RETURNING_PROFILE,
    main: (p) => ({
      ...p.tokens,
      is_new_user: false,
      invite_attached: true,
      user: { ...pickUser(RETURNING), coach_id: 'coach-9' },
    }),
  },
  {
    label: '(e) legacy row linked by email (supabase_id null)',
    seed: {
      users: [OTHER, { ...RETURNING, supabase_id: null }],
      userProfiles: [OTHER_PROFILE, RETURNING_PROFILE],
    },
    who: { supabaseId: 'sup-e', email: 'R@Example.test' },
    profile: RETURNING_PROFILE,
    main: (p) => ({
      ...p.tokens,
      is_new_user: false,
      invite_attached: false,
      user: pickUser(RETURNING),
    }),
  },
];

const GOOGLE_ACCOUNT_CHECK: Scenario = {
  label: '(g) create_account false with an account',
  seed: { users: [OTHER, RETURNING], userProfiles: [OTHER_PROFILE, RETURNING_PROFILE] },
  who: { supabaseId: 'sup-r', email: 'r@example.test' },
  opts: { createAccount: false },
  profile: RETURNING_PROFILE,
  main: (p) => ({
    ...p.tokens,
    is_new_user: false,
    invite_attached: false,
    account_exists: true,
    user: pickUser(RETURNING),
  }),
};

async function run(provider: Provider, scenario: Scenario) {
  const deps = buildService(buildPrisma(scenario.seed));
  if (scenario.coachId) attachWrites(deps, scenario.coachId);
  const res = await provider.signIn(deps, scenario.who, scenario.opts);
  return { deps, res };
}

beforeEach(() => {
  hooks().__supaSignInWithIdToken = undefined;
  hooks().__supaSignIn = undefined;
  delete process.env.SIGNUP_ROLE_CHOICE_ENABLED;
  delete process.env.APPLE_NONCE_REQUIRED;
});

describe.each([
  ['google', GOOGLE],
  ['apple', APPLE],
])('SIGNIN-PROFILE-BE: POST /auth/%s answers the saved profile', (_name, p) => {
  const [a, b, c, d, e] = SCENARIOS;

  it('(a) a returning user with a saved profile gets that row', async () => {
    const { res } = await run(p, a);
    expect(res.user.profile).toStrictEqual(RETURNING_PROFILE);
    expect(res.user.profile.onboardingCompleted).toBe(true);
  });

  it('(b) a returning user with no profile row gets profile null, the key present', async () => {
    const { res } = await run(p, b);
    expect(Object.keys(res.user)).toContain('profile');
    expect(res.user.profile).toBeNull();
  });

  it('(c) a brand-new user (is_new_user true) gets profile null, the key present', async () => {
    const { deps, res } = await run(p, c);
    expect(res.is_new_user).toBe(true);
    expect(deps.prisma.user.create).toHaveBeenCalledTimes(1);
    expect(Object.keys(res.user)).toContain('profile');
    expect(res.user.profile).toBeNull();
  });

  it('(d) a returning user whose invite code attaches gets the saved row after the re-read', async () => {
    const { deps, res } = await run(p, d);
    expect(deps.inviteCodes.attachUserToCoachByCode).toHaveBeenCalledTimes(1);
    expect(res.invite_attached).toBe(true);
    expect(res.user.coach_id).toBe('coach-9');
    expect(res.user.profile).toStrictEqual(RETURNING_PROFILE);
  });

  it('(e) a legacy row linked by email (supabase_id null) gets that user profile', async () => {
    const { deps, res } = await run(p, e);
    expect(deps.prisma.user.update).toHaveBeenCalledWith({
      where: { id: 'u-r' },
      data: { supabase_id: 'sup-e' },
    });
    expect(deps.prisma.user.create).not.toHaveBeenCalled();
    expect(res.user.id).toBe('u-r');
    expect(res.user.profile).toStrictEqual(RETURNING_PROFILE);
  });

  const all = p.name === 'google' ? [...SCENARIOS, GOOGLE_ACCOUNT_CHECK] : SCENARIOS;

  it.each(all.map((s): [string, Scenario] => [s.label, s]))(
    '(h) %s: every other key of the answer is main answer, unchanged',
    async (_label, scenario) => {
      const { res } = await run(p, scenario);
      expect(withoutProfile(res)).toStrictEqual(scenario.main(p));
    },
  );

  it.each(all.map((s): [string, Scenario] => [s.label, s]))(
    '(i) %s: the profile is read once, after the last write to the user row',
    async (_label, scenario) => {
      const { deps, res } = await run(p, scenario);
      const reads = profileReadOrders(deps.prisma);
      expect(reads).toHaveLength(1);
      expect(reads[0]).toBeGreaterThan(lastUserRowStep(deps));
      expect(res.user.profile).toStrictEqual(scenario.profile);
    },
  );

  it.each([
    ['with a saved profile', [OTHER_PROFILE, RETURNING_PROFILE]],
    ['with no profile row', [OTHER_PROFILE]],
  ])(
    '(j) %s: user is what POST /auth/login answers for the same account',
    async (_label, userProfiles) => {
      const prisma = buildPrisma({ users: [OTHER, RETURNING], userProfiles });
      const login = buildService(prisma);
      hooks().__supaSignIn = jest.fn(async () => ({
        data: {
          user: { id: 'sup-r', email: 'r@example.test' },
          session: { access_token: 'l-at', refresh_token: 'l-rt' },
        },
        error: null,
      }));
      const byEmail = await login.service.login('r@example.test', 'Aa1!aaaa');
      const res = await p.signIn(buildService(prisma), {
        supabaseId: 'sup-r',
        email: 'r@example.test',
      });
      expect(res.user).toStrictEqual(byEmail.user);
      expect(res.user.profile).toStrictEqual(byEmail.user.profile);
    },
  );
});

describe('SIGNIN-PROFILE-BE: Google create_account false', () => {
  it('(f) no account: the answer is today answer byte for byte, with no user and no profile read', async () => {
    const deps = buildService(buildPrisma({ users: [OTHER], userProfiles: [OTHER_PROFILE] }));
    const res = await GOOGLE.signIn(
      deps,
      { supabaseId: 'sup-x', email: 'x@example.test' },
      { createAccount: false },
    );
    expect(JSON.stringify(res)).toBe(
      JSON.stringify({ access_token: 'g-tok', is_new_user: false, account_exists: false }),
    );
    expect(res).toStrictEqual({ access_token: 'g-tok', is_new_user: false, account_exists: false });
    expect(res).not.toHaveProperty('user');
    expect(res).not.toHaveProperty('profile');
    expect(profileReadOrders(deps.prisma)).toHaveLength(0);
    expect(deps.prisma.user.create).not.toHaveBeenCalled();
  });

  it('(g) an account: today answer plus user.profile', async () => {
    const { res } = await run(GOOGLE, GOOGLE_ACCOUNT_CHECK);
    expect(res).toStrictEqual({
      access_token: 'g-tok',
      is_new_user: false,
      invite_attached: false,
      account_exists: true,
      user: { ...pickUser(RETURNING), profile: RETURNING_PROFILE },
    });
  });
});
