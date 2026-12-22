import type { AddressInfo } from 'node:net';
import { type INestApplication, Logger, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { ExecutionContextHost } from '@nestjs/core/helpers/execution-context-host';
import { Test } from '@nestjs/testing';
import { ThrottlerStorageService } from '@nestjs/throttler';
import { AccountDeletionService } from '../src/account-deletion/account-deletion.service';
import { AuthService } from '../src/auth/auth.service';
import { JwksVerifierService } from '../src/auth/jwks.service';
import { HttpExceptionFilter } from '../src/filters/http-exception.filter';
import { PrismaService } from '../src/prisma.service';
import { PtmService } from '../src/ptm/ptm.service';
import { THROTTLER_LIMITS, THROTTLER_ROUTE_LIMITS } from '../src/throttler/throttler.config';
import { UserThrottlerGuard } from '../src/throttler/user-throttler.guard';
import { AccountService } from '../src/users/account.service';
import { PreferencesService } from '../src/users/preferences.service';
import { UsersController } from '../src/users/users.controller';
import { UsersService } from '../src/users/users.service';

// NAME-ASK-BE (owner decision ALM-D145, #ALM-E143): "a client shouldnt be able to have no name". A person whose
// account has no real name (a Google or Apple sign-up that gave none) adds it once: PATCH /users/me/name { name }.
//
// The rules pinned here, over real HTTP with the production pipe, filter and guards, for a client and a coach:
//   (a) a missing name (empty, spaces, the address in any case, the address's first part) is filled, spaces tidied;
//   (b) a real name is never replaced: 409 name_already_set, nothing written, also when another request saves first;
//   (c) the same name again is a plain success and writes nothing;
//   (d) an address is refused with 400 name_is_address; an empty, too long or non-text name with a plain 400;
//   (e) only the signed-in person's own row, from the session; any other key in the body refuses the request;
//   (f) no session is a 401; an account being deleted is a 403;
//   (g) a client who has not confirmed their age yet can use it (it is asked before the setup questions);
//   (h) the answer is the GET /auth/me body; no answer or log line repeats a name that was refused or not saved;
//   (i) the signed-in default rate limit applies.

const CLIENT = 'client-1';
const COACH = 'coach-1';
const OTHER = 'client-2';
const EMAIL = 'jo.smith@example.test';
const OTHER_EMAIL = 'sam.other@example.test';

type Row = Record<string, unknown>;
type Where = Record<string, unknown>;

function world(seed: Row[]) {
  const users = seed.map((u) => ({ deleted_at: null, deletion_scheduled_at: null, ...u }) as Row);
  const matches = (where: Where) => (u: Row) =>
    Object.entries(where).every(([key, value]) => u[key] === value);
  // Runs once, between the route's read and its write.
  let between: (() => void) | undefined;
  const written = (where: Where, data: Row) => {
    between?.();
    between = undefined;
    const rows = users.filter(matches(where));
    for (const row of rows) Object.assign(row, data);
    return rows;
  };
  const update = jest.fn(async (args: { where: Where; data: Row }) => {
    const [row] = written(args.where, args.data);
    if (!row) throw new Error('no such row');
    return { ...row };
  });
  const updateMany = jest.fn(async (args: { where: Where; data: Row }) => ({
    count: written(args.where, args.data).length,
  }));
  const db = {
    user: {
      findUnique: async (args: { where: Where; include?: { profile?: boolean } }) => {
        const row = users.find(matches(args.where));
        return row ? { ...row, ...(args.include?.profile ? { profile: null } : {}) } : null;
      },
      update,
      updateMany,
    },
    // No date of birth is saved yet for anyone.
    userProfile: { findUnique: async () => null },
    coachSubscription: { findUnique: async () => null },
    accountDeletionReceipt: { findUnique: async () => null },
  };
  return {
    db,
    name: (id: string) => users.find((u) => u.id === id)?.name,
    saveBetween: (id: string, name: string) => {
      between = () => Object.assign(users.find(matches({ id })) ?? {}, { name });
    },
    writes: () => update.mock.calls.length + updateMany.mock.calls.length,
  };
}

describe('NAME-ASK-BE: PATCH /users/me/name', () => {
  let app: INestApplication;
  let deps: ReturnType<typeof world>;
  let auth: AuthService;
  let logged: string[];

  async function start(name: string, more: Row = {}) {
    deps = world([
      { id: CLIENT, supabase_id: `s-${CLIENT}`, email: EMAIL, role: 'student', name, ...more },
      { id: COACH, supabase_id: `s-${COACH}`, email: EMAIL, role: 'coach', name, ...more },
      { id: OTHER, supabase_id: `s-${OTHER}`, email: OTHER_EMAIL, role: 'student', name: '' },
    ]);
    const none: any = {};
    const db: any = deps.db;
    auth = new AuthService(db, none, none, none, none, none);
    const moduleRef = await Test.createTestingModule({
      controllers: [UsersController],
      providers: [
        { provide: PrismaService, useValue: db },
        { provide: UsersService, useValue: new UsersService(db) },
        { provide: AuthService, useValue: auth },
        { provide: PreferencesService, useValue: none },
        { provide: AccountService, useValue: none },
        { provide: AccountDeletionService, useValue: none },
        { provide: ConfigService, useValue: { get: () => undefined } },
        { provide: PtmService, useValue: { emit: jest.fn() } },
        {
          provide: JwksVerifierService,
          useValue: {
            verify: async (token: string) => {
              if (!token.startsWith('s-')) throw new Error('bad token');
              return { sub: token };
            },
          },
        },
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.listen(0, '127.0.0.1');
  }

  async function send(body: unknown, token: string | null) {
    const { port }: AddressInfo = app.getHttpServer().address();
    const res = await fetch(`http://127.0.0.1:${port}/users/me/name`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, text, body: JSON.parse(text) };
  }

  beforeEach(() => {
    process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-key';
    process.env.SUPABASE_URL ||= 'http://localhost:54321';
    logged = [];
    for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
        logged.push(JSON.stringify(args));
      });
    }
  });
  afterEach(async () => {
    await app.close();
    jest.restoreAllMocks();
  });

  describe.each([
    ['a client', CLIENT],
    ['a coach', COACH],
  ])('%s', (_who, id) => {
    const me = `s-${id}`;

    it.each([
      ['empty', ''],
      ['only spaces', '   '],
      ['the address', EMAIL],
      ['the address in capitals', EMAIL.toUpperCase()],
      ["the address's first part", 'jo.smith'],
    ])('(a)(g)(h) a saved name that is %s is filled, spaces tidied', async (_label, saved) => {
      await start(saved);
      const res = await send({ name: '  Jo \t  Smith ' }, me);
      expect(res).toMatchObject({ status: 200, body: { id, email: EMAIL, name: 'Jo Smith' } });
      expect(res.body).toEqual(JSON.parse(JSON.stringify(await auth.getMe(id))));
      expect(deps.name(id)).toBe('Jo Smith');
    });

    it('(b)(h) a real name is never replaced: 409 name_already_set', async () => {
      await start('Jo Saved');
      const res = await send({ name: 'Jo Smith' }, me);
      expect(res).toMatchObject({ status: 409, body: { code: 'name_already_set' } });
      expect(res.text).not.toMatch(/Jo/);
      expect(deps.name(id)).toBe('Jo Saved');
      expect(deps.writes()).toBe(0);
    });

    it('(b) another request saves a real name first: that name stays', async () => {
      await start('');
      deps.saveBetween(id, 'Jo First');
      expect(await send({ name: 'Jo Smith' }, me)).toMatchObject({
        status: 409,
        body: { code: 'name_already_set' },
      });
      expect(deps.name(id)).toBe('Jo First');
    });

    it('(c) another request saves the same name first: a plain success', async () => {
      await start('');
      deps.saveBetween(id, 'Jo Smith');
      expect(await send({ name: 'Jo Smith' }, me)).toMatchObject({
        status: 200,
        body: { name: 'Jo Smith' },
      });
    });

    it('(c) the same request twice: the same answer, written once', async () => {
      await start('');
      const first = await send({ name: 'Jo Smith' }, me);
      const second = await send({ name: ' Jo  Smith' }, me);
      expect(first.status).toBe(200);
      expect(second).toEqual(first);
      expect(deps.writes()).toBe(1);
    });

    it.each([
      ['the address', EMAIL],
      ['the address in capitals, padded', ` ${EMAIL.toUpperCase()} `],
      ['another address', 'someone.else@example.test'],
      ['text holding an address', `Jo (${EMAIL})`],
      ["the address's first part", 'jo.smith'],
    ])('(d)(h) %s is refused: 400 name_is_address', async (_label, name) => {
      await start('');
      const res = await send({ name }, me);
      expect(res).toMatchObject({ status: 400, body: { code: 'name_is_address' } });
      expect(res.text.toLowerCase()).not.toContain(name.trim().toLowerCase());
      expect(deps.name(id)).toBe('');
      expect(deps.writes()).toBe(0);
    });

    it.each([
      ['nothing', {}],
      ['an empty name', { name: '' }],
      ['spaces only', { name: ' \t  ' }],
      ['81 letters', { name: 'J'.repeat(81) }],
      ['a number', { name: 7 }],
      ['null', { name: null }],
      ['a list', { name: ['Jo Smith'] }],
    ])('(d)(h) %s is refused: 400', async (_label, body) => {
      await start('');
      const res = await send(body, me);
      expect(res.status).toBe(400);
      expect(res.text).not.toMatch(/JJ|Jo/);
      expect(deps.name(id)).toBe('');
      expect(deps.writes()).toBe(0);
    });

    it.each([
      ['one letter', 'J', 'J'],
      ['80 letters once tidied', ` ${'J'.repeat(80)} `, 'J'.repeat(80)],
      ['the first part with a capital', 'Jo.smith', 'Jo.smith'],
    ])('(d) %s is a name', async (_label, name, saved) => {
      await start('');
      expect((await send({ name }, me)).status).toBe(200);
      expect(deps.name(id)).toBe(saved);
    });

    it('(e) only the signed-in person is named, and the read is their own', async () => {
      await start('');
      expect((await send({ name: 'Jo Smith' }, me)).body.id).toBe(id);
      expect([CLIENT, COACH, OTHER].filter((who) => deps.name(who) !== '')).toEqual([id]);
    });

    it.each(['id', 'user_id', 'email', 'role'])(
      "(e) another person's %s in the body: refused, nobody is named",
      async (key) => {
        await start('');
        const res = await send({ name: 'Jo Smith', [key]: OTHER }, me);
        expect(res.status).toBe(400);
        expect(res.text).not.toMatch(/Jo/);
        expect(deps.writes()).toBe(0);
      },
    );

    it('(f) an account being deleted: 403, nothing written', async () => {
      await start('', { deletion_scheduled_at: new Date() });
      expect((await send({ name: 'Jo Smith' }, me)).status).toBe(403);
      expect(deps.writes()).toBe(0);
    });

    it('(h) no log line holds a name, sent or saved', async () => {
      await start('Jo Saved');
      await send({ name: 'Jo Smith' }, me);
      await send({ name: EMAIL }, me);
      await send({ name: 'J'.repeat(81) }, me);
      expect(logged.join('\n')).not.toMatch(/Jo |JJ|jo\.smith/i);
    });
  });

  it.each([
    ['no session', null],
    ['a token that is not valid', 'x-1'],
  ])('(f) %s: 401, nothing written', async (_label, token) => {
    await start('');
    expect((await send({ name: 'Jo Smith' }, token)).status).toBe(401);
    expect(deps.writes()).toBe(0);
  });

  it('(i) the signed-in default limit applies, per person', async () => {
    await start('');
    const handler = Reflect.get(UsersController.prototype, 'setMyName');
    expect(typeof handler).toBe('function');
    const storage = new ThrottlerStorageService();
    const guard = new UserThrottlerGuard(
      { throttlers: THROTTLER_LIMITS.map((t) => ({ ...t })) },
      storage,
      new Reflector(),
    );
    await guard.onModuleInit();
    const call = (id: string) => {
      const url = '/users/me/name';
      const req = { route: { path: url }, url, user: { id }, headers: {} };
      const res = { header: () => undefined, setHeader: () => undefined };
      return guard.canActivate(new ExecutionContextHost([req, res], UsersController, handler));
    };
    for (let i = 0; i < THROTTLER_ROUTE_LIMITS.RATELIMIT_AUTHED_PER_MIN; i += 1) await call(CLIENT);
    await expect(call(CLIENT)).rejects.toMatchObject({ status: 429 });
    await expect(call(COACH)).resolves.toBe(true);
    storage.onApplicationShutdown();
  });
});
