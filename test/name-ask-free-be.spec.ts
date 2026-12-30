import type { AddressInfo } from 'node:net';
import { type INestApplication, Logger, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { AccountDeletionService } from '../src/account-deletion/account-deletion.service';
import { AuditService } from '../src/audit/audit.service';
import { AuthController } from '../src/auth/auth.controller';
import { AuthService } from '../src/auth/auth.service';
import { JwksVerifierService } from '../src/auth/jwks.service';
import { InviteCodesService } from '../src/invite-codes/invite-codes.service';
import { PackagesService } from '../src/packages/packages.service';
import { PrismaService } from '../src/prisma.service';
import { PtmService } from '../src/ptm/ptm.service';
import { LoginThrottleResetService } from '../src/throttler/login-throttle-reset.service';
import { AccountService } from '../src/users/account.service';
import { PreferencesService } from '../src/users/preferences.service';
import { UsersController } from '../src/users/users.controller';
import { UsersService } from '../src/users/users.service';

// NAME-ASK-FREE-BE: PATCH /users/me/name goes live before NAME-SOURCE-BE (b#1325). Until that one
// is live, a Google or Apple sign-up that gives no name is saved with the person's own address as
// the name. test/name-ask-be.spec.ts pins the route itself; the rules pinned here are:
//   (a) such a person counts as having no name: the route saves one, GET /auth/me reads it back;
//   (b) no later Google or Apple sign-in puts the address back, or any other name;
//   (c) a coach saved that way who has packages on sale adds a name: the same packages stay on
//       sale, unchanged, and the coach can still publish.
// The real sign-in code, guards and package reads run on rows in memory. They hold with b#1325 too,
// which saves an empty name where main saves the address.

const EMAIL = 'jo.smith@example.test';
const NAME = 'Jo Smith';
const BUYER = 'buyer-1';

type Row = Record<string, any>;
type Rule = Record<string, any>;

let appleSession: () => unknown = () => ({});
jest.mock('@supabase/supabase-js', () => ({
  ...jest.requireActual('@supabase/supabase-js'),
  createClient: () => ({ auth: { signInWithIdToken: async () => appleSession() } }),
}));

/** Whether a row in memory fits the Prisma filter the code sent. An unknown rule throws. */
function fits(row: Row, where: Rule): boolean {
  return Object.entries(where).every(([key, rule]) => {
    if (key === 'NOT') return !fits(row, rule);
    if (key === 'AND') return rule.every((one: Rule) => fits(row, one));
    const value = row[key] ?? null;
    if (rule === null || typeof rule !== 'object') return value === rule;
    if ('not' in rule) return value !== null && value !== rule.not;
    if ('in' in rule) return rule.in.includes(value);
    if ('none' in rule) return !(value ?? []).some((one: Row) => fits(one, rule.none));
    if ('equals' in rule) return String(value).toLowerCase() === rule.equals.toLowerCase();
    if (value !== null && typeof value === 'object') return fits(value, rule);
    throw new Error(`no rule for ${key}`);
  });
}

function world(seed: { users?: Row[]; packages?: Row[] } = {}) {
  const users = (seed.users ?? []).map((u) => ({ ...u }));
  const packages = (seed.packages ?? []).map((p) => ({ ...p }));
  const read = (row: Row | undefined, include?: Rule) =>
    row ? { ...row, ...(include?.profile ? { profile: null } : {}) } : null;
  const save = (where: Rule, data: Row) => {
    const rows = users.filter((u) => fits(u, where));
    for (const row of rows) Object.assign(row, data);
    return rows;
  };
  const onSale = (where: Rule) =>
    packages.filter((p) => fits({ ...p, coach: users.find((u) => u.id === p.coach_id) }, where));
  const db: any = {
    user: {
      findUnique: async (args: Rule) =>
        read(
          users.find((u) => fits(u, args.where)),
          args.include,
        ),
      findFirst: async (args: Rule) => read(users.find((u) => fits(u, args.where))),
      count: async (args: Rule) => users.filter((u) => fits(u, args.where)).length,
      create: async ({ data }: Rule) => {
        const row = { id: `u-${users.length + 1}`, coach_id: null, ...data };
        users.push(row);
        return { ...row };
      },
      update: async ({ where, data }: Rule) => ({ ...save(where, data)[0] }),
      updateMany: async ({ where, data }: Rule) => ({ count: save(where, data).length }),
    },
    userProfile: { findUnique: async () => null },
    coachSubscription: { findUnique: async () => null, upsert: async () => ({}) },
    coachProfile: { findUnique: async () => null, create: async () => ({}) },
    auditLog: { create: async () => ({}) },
    // Reads only: a write to a package would throw.
    coachPackage: {
      findMany: async ({ where }: Rule) => onSale(where).map((p) => ({ ...p })),
      findUnique: async ({ where }: Rule) => read(onSale(where)[0]),
    },
  };
  db.$transaction = async (run: (tx: unknown) => unknown) => run(db);
  return { db, users, packages };
}

describe('NAME-ASK-FREE-BE: the name route before NAME-SOURCE-BE is live', () => {
  let app: INestApplication;
  let deps: ReturnType<typeof world>;
  let auth: AuthService;
  let packages: PackagesService;

  async function start(seed?: Parameters<typeof world>[0]) {
    deps = world(seed);
    const none: any = {};
    const db: any = deps.db;
    const analytics: any = { capture: () => undefined };
    const apple: any = {
      isConfigured: () => true,
      verify: async () => ({ sub: 'apple-1', email: EMAIL }),
    };
    const scope: any = { getHeadCoachIdForSubCoach: async () => null };
    auth = new AuthService(db, none, analytics, new AuditService(db), apple, none);
    packages = new PackagesService(db, scope);
    const moduleRef = await Test.createTestingModule({
      controllers: [AuthController, UsersController],
      providers: [
        { provide: PrismaService, useValue: db },
        { provide: AuthService, useValue: auth },
        { provide: UsersService, useValue: new UsersService(db) },
        { provide: InviteCodesService, useValue: none },
        { provide: LoginThrottleResetService, useValue: none },
        { provide: PreferencesService, useValue: none },
        { provide: AccountService, useValue: none },
        { provide: AccountDeletionService, useValue: none },
        { provide: ConfigService, useValue: { get: () => undefined } },
        { provide: PtmService, useValue: { emit: () => undefined } },
        { provide: JwksVerifierService, useValue: { verify: async (sub: string) => ({ sub }) } },
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.listen(0, '127.0.0.1');
  }

  async function call(method: string, path: string, body?: unknown) {
    const { port }: AddressInfo = app.getHttpServer().address();
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: 'Bearer sup-1' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  }

  /** Google's name is in its session; Apple's comes once, from the phone. */
  const signIns = {
    google: (name?: string, role?: 'coach') => {
      const user = {
        id: 'sup-1',
        email: EMAIL,
        email_confirmed_at: '2026-12-21T00:00:00Z',
        app_metadata: { provider: 'google', providers: ['google'] },
        user_metadata: name === undefined ? {} : { full_name: name },
        identities: [{ provider: 'google', identity_data: { email_verified: true } }],
      };
      Reflect.set(auth, 'supabaseAdmin', {
        auth: { getUser: async () => ({ data: { user }, error: null }) },
      });
      return auth.googleAuth('g-token', undefined, role);
    },
    apple: (name?: string, role?: 'coach') => {
      appleSession = () => ({
        data: {
          session: { access_token: 'at', refresh_token: 'rt' },
          user: { id: 'sup-1', email: EMAIL, user_metadata: {} },
        },
        error: null,
      });
      return auth.appleAuth('a-token', name, undefined, {}, undefined, role);
    },
  };

  const savedRoleChoice = process.env.SIGNUP_ROLE_CHOICE_ENABLED;
  beforeEach(() => {
    process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-key';
    process.env.SUPABASE_URL ||= 'http://localhost:54321';
    process.env.SIGNUP_ROLE_CHOICE_ENABLED = 'true';
    for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    }
  });
  afterEach(async () => {
    await app.close();
    jest.restoreAllMocks();
    if (savedRoleChoice === undefined) delete process.env.SIGNUP_ROLE_CHOICE_ENABLED;
    else process.env.SIGNUP_ROLE_CHOICE_ENABLED = savedRoleChoice;
  });

  describe.each([
    ['google', 'student'],
    ['google', 'coach'],
    ['apple', 'student'],
    ['apple', 'coach'],
  ] as const)('a new %s sign-up (%s) that gave no name', (provider, role) => {
    const signIn = signIns[provider];

    async function signUpThenName() {
      await start();
      await signIn(undefined, role === 'coach' ? 'coach' : undefined);
      expect(deps.users).toMatchObject([{ email: EMAIL, role }]);
      // Main saves the address; b#1325 saves ''. Both count as no name.
      expect([EMAIL, '']).toContain(deps.users[0].name);
      return call('PATCH', '/users/me/name', { name: NAME });
    }

    it('(a) saves one here and reads it back in GET /auth/me', async () => {
      const saved = await signUpThenName();
      expect(saved).toMatchObject({ status: 200, body: { email: EMAIL, name: NAME, role } });
      expect(await call('GET', '/auth/me')).toEqual(saved);
    });

    it.each([
      ['no name', undefined],
      ['the address as a name', EMAIL],
      ["the address's first part", 'jo.smith'],
      ['another name', 'Jo Other'],
    ])('(b) a returning sign-in that brings %s keeps the saved name', async (_label, brought) => {
      await signUpThenName();
      expect(await signIn(brought)).toMatchObject({ is_new_user: false, user: { name: NAME } });
      expect((await call('GET', '/auth/me')).body.name).toBe(NAME);
      expect(deps.users).toHaveLength(1);
    });
  });

  it.each(['coach', 'owner'])(
    '(c) a %s saved with the address, packages on sale: the name is saved, nothing on sale changes',
    async (role) => {
      const sold = {
        coach_id: 'coach-1',
        is_active: true,
        archived_at: null,
        published_at: new Date('2026-12-01T00:00:00Z'),
        currency: 'usd',
      };
      await start({
        users: [
          { id: 'coach-1', supabase_id: 'sup-1', email: EMAIL, name: EMAIL, role },
          { id: BUYER, supabase_id: 'sup-2', email: 'b@example.test', name: 'B', role: 'student' },
        ],
        packages: [
          { ...sold, id: 'one-time', billing_type: 'one_time', amount_cents: 9900 },
          { ...sold, id: 'monthly', billing_type: 'recurring', recurring_amount_cents: 4900 },
          { ...sold, id: 'free', billing_type: 'one_time', amount_cents: 0 },
          { ...sold, id: 'draft', published_at: null },
          { ...sold, id: 'archived', archived_at: new Date('2026-12-02T00:00:00Z') },
        ],
      });
      const shop = async () => ({
        list: await packages.listPublicForCoach('coach-1', BUYER),
        each: await Promise.all(deps.packages.map((p) => packages.getById(p.id, BUYER))),
        publishesFor: await packages.resolveSellingCoachId('coach-1'),
        rows: deps.packages.map((p) => ({ ...p })),
      });
      const before = await shop();
      expect(before.list.map((p) => p.id)).toEqual(['one-time', 'monthly', 'free']);

      expect(await call('PATCH', '/users/me/name', { name: NAME })).toMatchObject({
        status: 200,
        body: { id: 'coach-1', name: NAME, role },
      });
      expect(await shop()).toEqual(before);
      expect(deps.users.map((u) => u.name)).toEqual([NAME, 'B']);
    },
  );
});
