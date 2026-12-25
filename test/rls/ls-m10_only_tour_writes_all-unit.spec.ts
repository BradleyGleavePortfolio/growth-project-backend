/**
 * TOUR-KEEP-BE (#203-E165): the account remembers that a person skipped the tour and which tips they have seen.
 * GET and PATCH /users/me/preferences over real HTTP with the production pipe, filter and guards, for a client and a
 * coach. The table is a double here: what the one statement does to a row is in test/rls/tour-keep-rls.spec.ts.
 */
import type { AddressInfo } from 'node:net';
import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { AccountDeletionService } from '../../src/account-deletion/account-deletion.service';
import { AuthService } from '../../src/auth/auth.service';
import { JwksVerifierService } from '../../src/auth/jwks.service';
import { HttpExceptionFilter } from '../../src/filters/http-exception.filter';
import { PrismaService } from '../../src/prisma.service';
import { PtmService } from '../../src/ptm/ptm.service';
import { AccountService } from '../../src/users/account.service';
import { PreferencesService } from '../../src/users/ls-mut/m10_only_tour_writes_all/preferences.service';
import { UsersController } from '../../src/users/users.controller';
import { UsersService } from '../../src/users/users.service';

import { PreferencesService as RealPreferences } from '../../src/users/preferences.service';
const OTHER = 'somebody-else';
const ROLES: Record<string, string> = { 'client-1': 'student', 'coach-1': 'coach' };
/** The whole answer of today, for a person without a row. */
const TODAY = {
  homeModules: ['hero', 'milestone', 'trustcues', 'secondary'],
  notificationCadence: 'daily',
  motivationalTone: 'direct',
  units: 'imperial',
  firstDayOfWeek: 1,
};
const FRESH = { ...TODAY, tour: { skipped: false, seen: [] } };
/** The row as the statement hands it back. */
const ROW = {
  home_modules: ['hero'],
  notification_cadence: 'weekly',
  motivational_tone: 'gentle',
  units: 'metric',
  first_day_of_week: 0,
  tour_skipped_at: new Date('2026-12-24T12:00:00.000Z'),
  tour_seen: ['story', 'home'],
};
const ANSWER = {
  homeModules: ['hero'],
  notificationCadence: 'weekly',
  motivationalTone: 'gentle',
  units: 'metric',
  firstDayOfWeek: 0,
  tour: { skipped: true, seen: ['story', 'home'] },
};

describe('TOUR-KEEP-BE: the tour in /users/me/preferences', () => {
  let app: INestApplication;
  const upsert = jest.fn(async (args: { create: object }) => ({
    ...args.create,
    tour_skipped_at: null,
    tour_seen: [],
  }));
  const statement = jest.fn(async (_sql: readonly string[], ..._values: unknown[]) => [ROW]);
  const together = jest.fn((writes: Promise<unknown>[]) => Promise.all(writes));
  const written = () => [upsert.mock.calls.length, statement.mock.calls.length];

  beforeAll(async () => {
    const none = {};
    const db = {
      user: {
        findUnique: async ({ where }: { where: { supabase_id: string } }) =>
          ROLES[where.supabase_id]
            ? { id: where.supabase_id, role: ROLES[where.supabase_id], deleted_at: null }
            : null,
      },
      userProfile: { findUnique: async () => ({ date_of_birth: new Date('1990-01-01') }) },
      accountDeletionReceipt: { findUnique: async () => null },
      userPreferences: { findUnique: async () => null, upsert },
      $queryRaw: statement,
      $transaction: together,
    };
    const verify = async (sub: string) => {
      if (!ROLES[sub]) throw new Error('bad token');
      return { sub };
    };
    const module = await Test.createTestingModule({
      controllers: [UsersController],
      providers: [
        { provide: RealPreferences, useClass: PreferencesService },
        { provide: PrismaService, useValue: db },
        { provide: UsersService, useValue: none },
        { provide: AuthService, useValue: none },
        { provide: AccountService, useValue: none },
        { provide: AccountDeletionService, useValue: none },
        { provide: ConfigService, useValue: { get: () => undefined } },
        { provide: PtmService, useValue: { emit: jest.fn() } },
        { provide: JwksVerifierService, useValue: { verify } },
      ],
    }).compile();
    app = module.createNestApplication({ logger: false });
    const strict = { whitelist: true, forbidNonWhitelisted: true, transform: true };
    app.useGlobalPipes(new ValidationPipe(strict));
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.listen(0, '127.0.0.1');
  });
  afterAll(() => app.close());
  beforeEach(() => jest.clearAllMocks());

  const call = async (who: string | null, method: 'GET' | 'PATCH', body?: unknown) => {
    const { port }: AddressInfo = app.getHttpServer().address();
    const res = await fetch(`http://127.0.0.1:${port}/users/me/preferences`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(who ? { authorization: `Bearer ${who}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, text: await res.text() };
  };
  const ok = (answer: object) => ({ status: 200, text: JSON.stringify(answer) });

  describe.each([
    ['a client', 'client-1'],
    ['a coach', 'coach-1'],
  ])('%s', (_who, me) => {
    it('without a row reads the answer of today plus an empty tour, and nothing is written', async () => {
      expect(await call(me, 'GET')).toEqual(ok(FRESH));
      expect(written()).toEqual([0, 0]);
    });

    it('only "tour": the one statement, no other column, and the answer is the row it leaves', async () => {
      const body = { tour: { seen: ['story', 'home', 'story'], skipped: true } };
      expect(await call(me, 'PATCH', body)).toEqual(ok(ANSWER));
      expect(written()).toEqual([0, 1]);
      const values = statement.mock.calls[0].slice(1);
      expect(values).toEqual(expect.arrayContaining([me, ['story', 'home']]));
    });

    it('no "tour": the write of today, which names neither of the two columns', async () => {
      const answer = { ...FRESH, units: 'metric' };
      expect(await call(me, 'PATCH', { units: 'metric' })).toEqual(ok(answer));
      expect(await call(me, 'PATCH', {})).toEqual(ok(FRESH));
      expect(written()).toEqual([2, 0]);
      expect(JSON.stringify(upsert.mock.calls)).not.toContain('tour');
    });

    it('both: both writes in one transaction, answered with the row after the last of them', async () => {
      const body = { units: 'metric', tour: { restart: true } };
      expect(await call(me, 'PATCH', body)).toEqual(ok(ANSWER));
      expect(written()).toEqual([1, 1]);
      expect(together.mock.calls.map(([writes]) => writes.length)).toEqual([2]);
    });

    it("another person's row cannot be named", async () => {
      const body = { user_id: OTHER, id: OTHER, tour: { skipped: true, user_id: OTHER } };
      expect((await call(me, 'PATCH', body)).status).toBe(200);
      const sent = JSON.stringify([upsert.mock.calls, statement.mock.calls]);
      expect(sent).toContain(me);
      expect(sent).not.toContain(OTHER);
    });
  });

  it.each([
    [null],
    [[]],
    ['restart'],
    [7],
    [{}],
    [{ skipped: false }],
    [{ skipped: 'true' }],
    [{ skipped: 1 }],
    [{ restart: false }],
    [{ restart: 'true' }],
    [{ seen: 'story' }],
    [{ seen: null }],
    [{ seen: { 0: 'story' } }],
    [{ seen: ['', 'a', 'a b', 'Story', '_story', '1st', 'story-1', 'story\n', 'caf\u00e9'] }],
    [{ seen: [7, null, ['story'], 'a'.repeat(33)] }],
  ])('"tour": %j says nothing: 200, no 400, and nothing is written', async (tour) => {
    expect(await call('client-1', 'PATCH', { tour })).toEqual(ok(FRESH));
    expect(written()).toEqual([0, 0]);
  });

  it('an id of 2 and one of 32 letters, digits or underscores fit; of 500 ids the first 60 go', async () => {
    const ids = [
      'ab',
      `z${'9'.repeat(31)}`,
      'coach_Home2',
      ...Array.from({ length: 500 }, (_, i) => `t${i}`),
    ];
    await call('client-1', 'PATCH', { tour: { seen: ['no way', ...ids] } });
    expect(statement.mock.calls[0]).toContainEqual(ids.slice(0, 60));
  });

  it.each([
    ['no login', null],
    ['a login that is not valid', 'nobody'],
  ])('%s: 401, nothing written', async (_label, who) => {
    expect((await call(who, 'GET')).status).toBe(401);
    expect((await call(who, 'PATCH', { tour: { skipped: true } })).status).toBe(401);
    expect(written()).toEqual([0, 0]);
  });
});
