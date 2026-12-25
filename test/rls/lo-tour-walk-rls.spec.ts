/** LO review probe for the tour of the account: the real routes on a real Postgres. Throwaway, never merged. */
import { randomUUID } from 'crypto';
import type { AddressInfo } from 'node:net';
import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { AccountDeletionService } from '../../src/account-deletion/account-deletion.service';
import { AuthService } from '../../src/auth/auth.service';
import { JwksVerifierService } from '../../src/auth/jwks.service';
import { DataExportService } from '../../src/data-export/data-export.service';
import { HttpExceptionFilter } from '../../src/filters/http-exception.filter';
import { PrismaService } from '../../src/prisma.service';
import { PtmService } from '../../src/ptm/ptm.service';
import { AccountService } from '../../src/users/account.service';
import { PreferencesService } from '../../src/users/preferences.service';
import { UsersController } from '../../src/users/users.controller';
import { UsersService } from '../../src/users/users.service';
import { MainPreferencesService } from './lo-tour/main-preferences';

const DB_URL = process.env.TEST_DATABASE_URL ?? '';
if (!DB_URL) throw new Error('needs a database');
const base = DB_URL.split('?')[0];
type Deps = ConstructorParameters<typeof AccountDeletionService>;
const stub = <T>(v: unknown): T => v as T;
const quiet = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : async () => 'none') });

describe('LO walk: the tour of the account', () => {
  const prisma = new PrismaService({ datasources: { db: { url: `${base}?connection_limit=12` } } });
  const pooled = new PrismaService({
    datasources: { db: { url: `${base}?connection_limit=4&pgbouncer=true` } },
  });
  const old = new MainPreferencesService(prisma);
  const now = new PreferencesService(prisma);
  let app: INestApplication;

  beforeAll(async () => {
    const none = {};
    const module = await Test.createTestingModule({
      controllers: [UsersController],
      providers: [
        PreferencesService,
        { provide: PrismaService, useValue: prisma },
        { provide: UsersService, useValue: none },
        { provide: AuthService, useValue: none },
        { provide: AccountService, useValue: none },
        { provide: AccountDeletionService, useValue: none },
        { provide: ConfigService, useValue: { get: () => undefined } },
        { provide: PtmService, useValue: { emit: () => undefined } },
        { provide: JwksVerifierService, useValue: { verify: async (sub: string) => ({ sub }) } },
      ],
    }).compile();
    app = module.createNestApplication({ logger: false });
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.listen(0, '127.0.0.1');
  });
  afterAll(async () => {
    await app.close();
    await prisma.$disconnect();
    await pooled.$disconnect();
  });

  const person = async (role: 'student' | 'coach' = 'student', coach_id: string | null = null) => {
    const id = randomUUID();
    const data = { id, supabase_id: id, email: `${id}@example.test`, name: 'Walk', role, coach_id };
    await prisma.user.create({ data });
    await prisma.userProfile.create({ data: { user_id: id, date_of_birth: new Date('1990-01-01') } });
    return id;
  };
  const http = async (who: string, method: string, body?: unknown) => {
    const { port }: AddressInfo = app.getHttpServer().address();
    const res = await fetch(`http://127.0.0.1:${port}/users/me/preferences`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${who}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const row = async (id: string) =>
    (
      await prisma.$queryRaw<{ r: Record<string, unknown> }[]>`
        SELECT to_jsonb(p) AS r FROM "UserPreferences" p WHERE "user_id" = ${id}`
    )[0]?.r;
  const same = (a: Record<string, unknown>, b: Record<string, unknown>) => {
    const strip = ({ id: _i, user_id: _u, updated_at: _t, ...rest }: Record<string, unknown>) => rest;
    expect(strip(a)).toEqual(strip(b));
  };

  it.each(['student', 'coach'] as const)(
    '1. %s: Skip on one phone while the other sends its tips one by one and the units change: all is kept',
    async (role) => {
      for (let i = 0; i < 40; i++) {
        const id = await person(role);
        const tips = ['story', 'home', 'train', 'food', 'coach_Home2'];
        const answers = await Promise.all([
          http(id, 'PATCH', { tour: { skipped: true } }),
          ...tips.map((t) => http(id, 'PATCH', { tour: { seen: [t] } })),
          http(id, 'PATCH', { units: 'metric' }),
          http(id, 'PATCH', { notif_permission_state: 'granted', tour: { seen: ['story'] } }),
        ]);
        expect(answers.map((a) => a.status)).toEqual(answers.map(() => 200));
        const { body } = await http(id, 'GET');
        expect(body.tour.skipped).toBe(true);
        expect([...body.tour.seen].sort()).toEqual([...tips].sort());
        expect(await prisma.userPreferences.count({ where: { user_id: id } })).toBe(1);
      }
    },
    120000,
  );

  it.each(['student', 'coach'] as const)(
    '2. %s: skip, restart from Settings, the other phone reads it, tips again, skip again',
    async (role) => {
      const id = await person(role);
      expect((await http(id, 'GET')).body.tour).toEqual({ skipped: false, seen: [] });
      expect(await row(id)).toBeUndefined();
      const steps: [object, object][] = [
        [{ seen: ['story'] }, { skipped: false, seen: ['story'] }],
        [{ skipped: true }, { skipped: true, seen: ['story'] }],
        [{ skipped: false }, { skipped: true, seen: ['story'] }],
        [{ restart: true }, { skipped: false, seen: [] }],
        [{ restart: true }, { skipped: false, seen: [] }],
        [{ seen: ['train'] }, { skipped: false, seen: ['train'] }],
        [{ restart: true, seen: ['story'], skipped: true }, { skipped: true, seen: ['story'] }],
        [{ restart: 'true', seen: ['food'] }, { skipped: true, seen: ['story', 'food'] }],
      ];
      for (const [said, want] of steps) {
        const answer = await http(id, 'PATCH', { tour: said });
        expect([answer.status, answer.body.tour]).toEqual([200, want]);
        expect((await http(id, 'GET')).body).toEqual(answer.body);
      }
    },
  );

  it('3. a body without tour: 400 random bodies leave the row and the answer as the server of main does', async () => {
    const pick = <T>(list: T[]): T => list[Math.floor(Math.random() * list.length)];
    const [a, b] = [await person(), await person()];
    const pool: Record<string, unknown[]> = {
      homeModules: [['hero'], ['community', 'hero'], [], ['nope'], 'hero', null, [1, 'milestone']],
      notificationCadence: ['daily', 'weekly', 'off', 'x', null, 3],
      motivationalTone: ['gentle', 'direct', 'drill', '', null],
      units: ['metric', 'imperial', 'stone', null],
      firstDayOfWeek: [0, 1, 6, 5, '1', null],
      notif_permission_state: ['granted'],
    };
    await now.patchPreferences(b, { tour: { skipped: true, seen: ['story'] } });
    await old.patchPreferences(a, {});
    for (let i = 0; i < 400; i++) {
      const body: Record<string, unknown> = {};
      for (const key of Object.keys(pool)) if (Math.random() < 0.4) body[key] = pick(pool[key]);
      const wasAnswer = { ...(await old.patchPreferences(a, body as never)) } as Record<string, unknown>;
      const { tour, ...rest } = (await now.patchPreferences(b, body as never)) as unknown as Record<string, unknown>;
      delete wasAnswer.tour;
      expect(rest).toEqual(wasAnswer);
      expect(tour).toEqual({ skipped: true, seen: ['story'] });
      const [ra, rb] = [await row(a), await row(b)];
      same({ ...ra, tour_seen: 0, tour_skipped_at: 0 }, { ...rb, tour_seen: 0, tour_skipped_at: 0 });
    }
  });

  it('4. only tour, on a row made by hand with every other column off its default: none of them moves', async () => {
    const id = await person();
    await prisma.userPreferences.create({
      data: {
        user_id: id,
        home_modules: ['community', 'x_unknown'],
        notification_cadence: 'odd value',
        motivational_tone: 'drill',
        units: 'metric',
        first_day_of_week: 3,
      },
    });
    const before = await row(id);
    for (const said of [{ seen: ['story'] }, { skipped: true }, { restart: true }, { restart: true, seen: ['ab'] }]) {
      await http(id, 'PATCH', { tour: said });
    }
    const { tour_seen, tour_skipped_at, updated_at: _u, ...rest } = await row(id);
    const { tour_seen: _s, tour_skipped_at: _k, updated_at: _v, ...was } = before;
    expect(rest).toEqual(was);
    expect([tour_seen, tour_skipped_at]).toEqual([['ab'], null]);
  });

  it('5. tour that says nothing beside a setting: the setting is saved, the tour stays', async () => {
    const id = await person();
    await http(id, 'PATCH', { tour: { skipped: true, seen: ['story'] } });
    for (const tour of [null, [], 'restart', {}, { seen: ['A B'] }, { restart: 1 }, { skipped: false }]) {
      const units = Math.random() < 0.5 ? 'metric' : 'imperial';
      const answer = await http(id, 'PATCH', { units, tour });
      expect(answer.body).toMatchObject({ units, tour: { skipped: true, seen: ['story'] } });
    }
  });

  it('6. a pooled connection (pgbouncer=true): the same statement and the transaction of both', async () => {
    const service = new PreferencesService(pooled);
    const id = await person();
    await Promise.all(
      Array.from({ length: 30 }, (_, i) =>
        service.patchPreferences(id, i % 3 ? { tour: { seen: [`tip_${i}`] } } : { units: 'metric', tour: { skipped: true } }),
      ),
    );
    const last = await service.getPreferences(id);
    expect([last.units, last.tour.skipped, last.tour.seen.length]).toEqual(['metric', true, 20]);
  });

  it('7. new ids keep the order they came in, also where the alphabet says otherwise', async () => {
    const id = await person();
    await http(id, 'PATCH', { tour: { seen: ['zz', 'mm'] } });
    const { body } = await http(id, 'PATCH', { tour: { seen: ['yy', 'mm', 'aa', 'ZZ', 'bb'] } });
    expect(body.tour.seen).toEqual(['zz', 'mm', 'yy', 'aa', 'bb']);
  });

  it('8. a year later: the download holds both facts, then the real deletion takes the row and leaves the other one', async () => {
    const coach = await person('coach');
    const [mine, other] = [await person('student', coach), await person('student', coach)];
    for (const id of [mine, other, coach]) {
      await http(id, 'PATCH', { units: 'metric', tour: { skipped: true, seen: ['story', 'home'] } });
      await prisma.$executeRaw`UPDATE "UserPreferences" SET "tour_skipped_at" = '2025-12-20', "updated_at" = '2025-12-20' WHERE "user_id" = ${id}`;
    }
    const exporter = new DataExportService(prisma);
    const build: (u: string, e: string) => Promise<{ buffer: Buffer }> = Reflect.get(exporter, '_buildArchive');
    for (const id of [mine, coach]) {
      const text = (await build.call(exporter, id, randomUUID())).buffer.toString('utf8');
      const file = JSON.parse(text);
      expect(file.preferences).toHaveLength(1);
      expect(file.preferences[0]).toMatchObject({
        user_id: id,
        units: 'metric',
        tour_skipped_at: '2025-12-20T00:00:00.000Z',
        tour_seen: ['story', 'home'],
      });
      // Nobody else's tour is in it: the coach's file has one row of two facts and no more.
      expect(text.split('tour_skipped_at')).toHaveLength(2);
    }
    const deletion = new AccountDeletionService(
      prisma,
      stub<Deps[1]>({ write: async () => undefined }),
      stub<Deps[2]>({ get: () => undefined }),
      stub<Deps[3]>({ getClient: () => ({ auth: { admin: { deleteUser: async () => ({ error: null }) } } }) }),
      stub<Deps[4]>(quiet),
      stub<Deps[5]>({ collect: async () => [], withoutRetainedMedia: async () => [], purge: async () => ({ removed: 0, byKind: {} }) }),
      stub<Deps[6]>({ collectSubscriptionIds: async () => [], collectUnboundAttemptSubscriptionIds: async () => [], cancelAll: async () => ({ canceled: 0, alreadyInactive: 0 }) }),
      stub<Deps[7]>({ collect: async () => ({}), erase: async () => ({ outcomes: {}, left: null }) }),
    );
    const others = [await row(other), await row(coach)];
    expect((await deletion.finalizeUserDeletion(mine, { mode: 'admin' })).outcome).toBe('finalized');
    expect(await row(mine)).toBeUndefined();
    expect([await row(other), await row(coach)]).toEqual(others);
    const late = await http(mine, 'PATCH', { tour: { seen: ['late'] } });
    expect(late.status).toBe(403);
    expect(await row(mine)).toBeUndefined();
    expect((await deletion.finalizeUserDeletion(coach, { mode: 'admin' })).outcome).toBe('finalized');
    expect(await row(coach)).toBeUndefined();
    expect(await row(other)).toEqual(others[0]);
  }, 120000);

  it('9. an account that waits for its deletion: 403 on read and write, the facts stay and come back with it', async () => {
    const id = await person();
    await http(id, 'PATCH', { tour: { skipped: true, seen: ['story'] } });
    await prisma.user.update({ where: { id }, data: { deletion_scheduled_at: new Date() } });
    expect((await http(id, 'PATCH', { tour: { restart: true } })).status).toBe(403);
    await prisma.user.update({ where: { id }, data: { deletion_scheduled_at: null } });
    expect((await http(id, 'GET')).body.tour).toEqual({ skipped: true, seen: ['story'] });
  });

  it('10. no table is rewritten and the row before keeps its bytes: relfilenode before and after the migration', async () => {
    const [{ n }] = await prisma.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM information_schema.columns WHERE table_name = 'UserPreferences' AND column_name LIKE 'tour%'`;
    expect(Number(n)).toBe(2);
    const node = async () =>
      (await prisma.$queryRaw<{ f: string }[]>`SELECT pg_relation_filenode('"UserPreferences"')::text AS f`)[0].f;
    const f1 = await node();
    await prisma.$transaction([
      prisma.$executeRawUnsafe('ALTER TABLE "UserPreferences" DROP COLUMN "tour_seen", DROP COLUMN "tour_skipped_at"'),
      prisma.$executeRawUnsafe(`ALTER TABLE "UserPreferences" ADD COLUMN IF NOT EXISTS "tour_skipped_at" TIMESTAMP(3), ADD COLUMN IF NOT EXISTS "tour_seen" TEXT[] NOT NULL DEFAULT '{}'`),
    ]);
    expect(await node()).toBe(f1);
    const triggers = await prisma.$queryRaw<unknown[]>`
      SELECT tgname::text FROM pg_trigger WHERE tgrelid = '"UserPreferences"'::regclass AND NOT tgisinternal`;
    expect(triggers).toEqual([]);
  });
});
