/** Attack file of a review seat. Never merged. */
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import type { AddressInfo } from 'node:net';
import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { Client } from 'pg';
import { AccountDeletionService } from '../../src/account-deletion/account-deletion.service';
import { JwtAuthGuard } from '../../src/auth/auth.guard';
import { AuthService } from '../../src/auth/auth.service';
import { HttpExceptionFilter } from '../../src/filters/http-exception.filter';
import { PrismaService } from '../../src/prisma.service';
import { AccountService } from '../../src/users/account.service';
import { PreferencesService } from '../../src/users/preferences.service';
import { UsersController } from '../../src/users/users.controller';
import { UsersService } from '../../src/users/users.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { OldPreferencesService } from './ls-old-preferences';

const DB_URL = liveTestDatabaseUrl({ required: true });
const PLAIN = DB_URL.split('?')[0];
const DIR = join(__dirname, '../../prisma/migrations/20270502013800_tour_state');
const UP = readFileSync(join(DIR, 'migration.sql'), 'utf8');
const DOWN = readFileSync(join(DIR, 'down.sql'), 'utf8');
type Tour = { skipped: boolean; seen: string[] };

describe('LS attack', () => {
  const prisma = new PrismaService({ datasources: { db: { url: `${PLAIN}?connection_limit=12` } } });
  const fresh = new PreferencesService(prisma);
  const old = new OldPreferencesService(prisma);
  const person = async (role: 'student' | 'coach' = 'student') => {
    const id = randomUUID();
    await prisma.user.create({
      data: { id, supabase_id: id, email: `${id}@example.test`, name: 'Live person', role },
    });
    return id;
  };
  const tourOf = async (id: string) => (await fresh.getPreferences(id)).tour as Tour;
  const pg = async () => {
    const c = new Client({ connectionString: PLAIN });
    await c.connect();
    return c;
  };
  const columns = async () =>
    (
      await prisma.$queryRaw<{ n: string }[]>`
      SELECT column_name::text AS n FROM information_schema.columns
       WHERE table_schema='public' AND table_name='UserPreferences' AND column_name LIKE 'tour%' ORDER BY 1`
    ).map((r) => r.n);

  afterAll(() => prisma.$disconnect());

  it('A1 the upsert of main against a skip and a body with both, no row before: 200 rounds', async () => {
    const bad: unknown[] = [];
    for (let i = 0; i < 200; i++) {
      const id = await person();
      const r = await Promise.allSettled([
        old.patchPreferences(id, { units: 'metric' }),
        fresh.patchPreferences(id, { tour: { skipped: true } }),
        old.patchPreferences(id, { motivationalTone: 'gentle' }),
        fresh.patchPreferences(id, { firstDayOfWeek: 0, tour: { seen: ['story'] } }),
      ]);
      const errs = r.filter((x) => x.status === 'rejected').map((x) => String((x as PromiseRejectedResult).reason));
      const t = await tourOf(id);
      if (errs.length || !t.skipped || t.seen.join() !== 'story') bad.push({ errs, t });
    }
    expect(bad).toEqual([]);
  });

  it('A2 the same on a row that is there, and with old bodies sent one behind the other', async () => {
    const bad: unknown[] = [];
    for (let i = 0; i < 200; i++) {
      const id = await person();
      await old.patchPreferences(id, { units: 'metric' });
      const r = await Promise.allSettled([
        fresh.patchPreferences(id, { tour: { skipped: true, seen: [`a${i}`] } }),
        (async () => {
          await old.patchPreferences(id, { motivationalTone: 'gentle' });
          await old.patchPreferences(id, { motivationalTone: 'drill' });
        })(),
        fresh.patchPreferences(id, { units: 'imperial', tour: { seen: ['bb'] } }),
        fresh.patchPreferences(id, { tour: { seen: ['cc', `a${i}`] } }),
      ]);
      const errs = r.filter((x) => x.status === 'rejected');
      const t = await tourOf(id);
      if (errs.length || !t.skipped || [...t.seen].sort().join() !== [`a${i}`, 'bb', 'cc'].sort().join())
        bad.push({ errs, t });
    }
    expect(bad).toEqual([]);
  });

  it('B a restart that crosses a skip: each end is one that an order can give; one after the other keeps the later', async () => {
    const seen: Record<string, number> = {};
    for (let i = 0; i < 200; i++) {
      const id = await person();
      if (i % 2) await fresh.patchPreferences(id, { tour: { seen: ['old'], skipped: true } });
      await Promise.all([
        fresh.patchPreferences(id, { tour: { restart: true, seen: ['story'] } }),
        fresh.patchPreferences(id, { tour: { skipped: true, seen: ['home'] } }),
      ]);
      const t = await tourOf(id);
      const key = `${t.skipped}:${t.seen.join()}`;
      seen[key] = (seen[key] ?? 0) + 1;
    }
    console.log('B ends', JSON.stringify(seen));
    expect(Object.keys(seen).every((k) => ['false:story', 'true:story,home'].includes(k))).toBe(true);
    const id = await person();
    await fresh.patchPreferences(id, { tour: { restart: true } });
    await fresh.patchPreferences(id, { tour: { skipped: true } });
    expect(await tourOf(id)).toEqual({ skipped: true, seen: [] });
    // the same restart sent once more by a phone that lost the answer
    await fresh.patchPreferences(id, { tour: { restart: true } });
    console.log('B late restart again', JSON.stringify(await tourOf(id)));
  });

  it('C 100 writes at once on one row, bodies with both among them: no deadlock, nothing lost', async () => {
    const id = await person();
    const r = await Promise.allSettled(
      Array.from({ length: 100 }, (_, i) =>
        i % 3 === 0
          ? fresh.patchPreferences(id, { units: i % 2 ? 'metric' : 'imperial', tour: { seen: [`t${i % 50}`] } })
          : i % 3 === 1
            ? fresh.patchPreferences(id, { tour: { seen: [`t${i % 50}`], skipped: i === 40 ? true : false } as never })
            : old.patchPreferences(id, { firstDayOfWeek: 6 }),
      ),
    );
    expect(r.filter((x) => x.status === 'rejected')).toEqual([]);
    const t = await tourOf(id);
    expect(t.skipped).toBe(true);
    const want = new Set(Array.from({ length: 100 }, (_, i) => i).filter((i) => i % 3 !== 2).map((i) => `t${i % 50}`));
    expect([...t.seen].sort()).toEqual([...want].sort());
  });

  it('D the answers without tour are those of main, for twenty bodies, fit or not', async () => {
    const bodies: Record<string, unknown>[] = [
      {}, { units: 'metric' }, { units: 5 }, { units: null }, { homeModules: [] }, { homeModules: ['x'] },
      { homeModules: ['hero', 'hero', 'x'] }, { homeModules: 'hero' }, { notificationCadence: 'off' },
      { notificationCadence: 'never' }, { motivationalTone: 'drill' }, { motivationalTone: {} },
      { firstDayOfWeek: 0 }, { firstDayOfWeek: 3 }, { firstDayOfWeek: '0' }, { foo: 1 }, { user_id: 'x' },
      { homeModules: ['community'], units: 'metric', firstDayOfWeek: 6 }, { seen: ['story'] }, { skipped: true },
    ];
    const a = await person();
    const b = await person();
    for (const body of bodies) {
      const was = await old.patchPreferences(a, body as never);
      const { tour, ...now } = await fresh.patchPreferences(b, body as never);
      expect(JSON.stringify(now)).toBe(JSON.stringify({ ...was, tour: undefined }));
      expect(tour).toEqual({ skipped: false, seen: [] });
    }
    // values in the row that the app does not know
    for (const id of [a, b]) {
      await prisma.$executeRaw`UPDATE "UserPreferences" SET units='stone', home_modules=ARRAY['x'], first_day_of_week=4 WHERE user_id=${id}`;
    }
    const was = await old.patchPreferences(a, { motivationalTone: 'gentle' });
    const { tour: _t, ...now } = await fresh.patchPreferences(b, { motivationalTone: 'gentle' });
    expect(JSON.stringify(now)).toBe(JSON.stringify({ ...was, tour: undefined }));
  });

  it('E a row whose home_modules is NULL (the column allows it): the tour is written and answered', async () => {
    const id = await person();
    await fresh.patchPreferences(id, { tour: { seen: ['story'] } });
    await prisma.$executeRaw`UPDATE "UserPreferences" SET home_modules = NULL WHERE user_id = ${id}`;
    const read = await fresh.getPreferences(id);
    expect(read.homeModules).toEqual(['hero', 'milestone', 'trustcues', 'secondary']);
    const said = await fresh.patchPreferences(id, { tour: { skipped: true } }).then((r) => JSON.stringify(r.tour), (e) => String(e));
    console.log('E answer', said, 'row', JSON.stringify(await tourOf(id)));
  });

  it('G one connection for everything: bodies with both, a skip and an old body at once do not wait for each other for good', async () => {
    const one = new PrismaService({ datasources: { db: { url: `${PLAIN}?connection_limit=1` } } });
    const s1 = new PreferencesService(one);
    const o1 = new OldPreferencesService(one);
    const id = await person();
    await Promise.all(
      Array.from({ length: 30 }, (_, i) =>
        i % 3 === 0 ? s1.patchPreferences(id, { units: 'metric', tour: { seen: [`t${i}`] } })
          : i % 3 === 1 ? s1.patchPreferences(id, { tour: { skipped: true } }) : o1.patchPreferences(id, { units: 'metric' })),
    );
    const t = await tourOf(id);
    expect([t.skipped, t.seen.length]).toEqual([true, 10]);
    await one.$disconnect();
  });

  it('I a body with both, while another connection holds the row: both parts or none', async () => {
    const id = await person();
    await fresh.patchPreferences(id, { tour: { seen: ['aa'] } });
    const c = await pg();
    await c.query('BEGIN');
    await c.query('SELECT 1 FROM "UserPreferences" WHERE user_id=$1 FOR UPDATE', [id]);
    const p = fresh.patchPreferences(id, { units: 'metric', tour: { skipped: true, seen: ['bb'] } });
    await new Promise((r) => setTimeout(r, 300));
    expect(await fresh.getPreferences(id)).toMatchObject({ units: 'imperial', tour: { skipped: false, seen: ['aa'] } });
    await c.query(`UPDATE "UserPreferences" SET tour_seen = tour_seen || ARRAY['cc'], tour_skipped_at='2026-01-01' WHERE user_id=$1`, [id]);
    await c.query('COMMIT');
    expect(await p).toMatchObject({ units: 'metric', tour: { skipped: true, seen: ['aa', 'cc', 'bb'] } });
    const [r] = await prisma.$queryRaw<{ at: string }[]>`SELECT tour_skipped_at::text at FROM "UserPreferences" WHERE user_id=${id}`;
    expect(r.at).toBe('2026-01-01 00:00:00');
    await c.end();
  });

  it('F a person that is gone: main and now', async () => {
    const id = randomUUID();
    const err = async (p: Promise<unknown>) => p.then(() => 'no error', (e) => `${e.code} ${e.name}`);
    console.log('F main:', await err(old.patchPreferences(id, { units: 'metric' })));
    console.log('F now :', await err(fresh.patchPreferences(id, { tour: { skipped: true } })));
    console.log('F both:', await err(fresh.patchPreferences(id, { units: 'metric', tour: { skipped: true } })));
    expect(await prisma.userPreferences.count({ where: { user_id: id } })).toBe(0);
  });

  describe('H over HTTP with the real pipe, filter and service', () => {
    let app: INestApplication;
    let me = '';
    let other = '';
    beforeAll(async () => {
      me = await person();
      other = await person();
      await fresh.patchPreferences(other, { units: 'metric', tour: { seen: ['mine'] } });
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
        ],
      })
        .overrideGuard(JwtAuthGuard)
        .useValue({
          canActivate: (c: { switchToHttp(): { getRequest(): { user?: unknown } } }) => {
            c.switchToHttp().getRequest().user = { id: me, role: 'student' };
            return true;
          },
        })
        .compile();
      app = module.createNestApplication({ logger: false, rawBody: true });
      app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
      app.useGlobalFilters(new HttpExceptionFilter());
      await app.listen(0, '127.0.0.1');
    });
    afterAll(() => app?.close());
    const send = async (raw?: string) => {
      const { port } = app.getHttpServer().address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${port}/users/me/preferences`, {
        method: 'PATCH',
        headers: raw === undefined ? {} : { 'content-type': 'application/json' },
        body: raw,
      });
      return { status: res.status, text: await res.text() };
    };

    it.each([
      ['100000 ids', JSON.stringify({ tour: { seen: Array.from({ length: 100000 }, (_, i) => `t${i}`) } }), 413],
      ['11000 ids', JSON.stringify({ tour: { seen: Array.from({ length: 11000 }, (_, i) => `t${i}`) } }), 200],
      ['NUL', '{"tour":{"seen":["a\\u0000b","ok\\u0000"]}}', 200],
      ['a very long id', JSON.stringify({ tour: { seen: ['a'.repeat(90000)] } }), 200],
      ['half a character', '{"tour":{"seen":["ab\\ud800"]}}', 200],
      ['names of Object', '{"tour":{"seen":["__proto__"],"__proto__":{"skipped":true,"restart":true}}}', 200],
      ['a second tour in one body', '{"tour":{"restart":true},"tour":{"seen":["twice"]}}', 200],
      ['deep', `{"tour":${'['.repeat(5000)}${']'.repeat(5000)}}`, 200],
      ['a list as the body', '[{"tour":{"skipped":true}}]', 200],
      ['no body', undefined, 500],
      ['not JSON', '{"tour":', 400],
      ['another person', '{"user_id":"OTHER","userId":"OTHER","id":"OTHER","where":{"user_id":"OTHER"},"tour":{"seen":["bad"],"user_id":"OTHER","id":"OTHER"}}', 200],
    ])('%s', async (label, raw, status) => {
      const before = await prisma.$queryRaw`SELECT to_jsonb(p) r FROM "UserPreferences" p WHERE user_id = ${other}`;
      const res = await send(raw?.replace(/OTHER/g, other));
      console.log('H', label, res.status, res.text.slice(0, 160), 'tour', JSON.stringify((await tourOf(me)).seen.length));
      expect(res.status).toBe(status);
      expect(await prisma.$queryRaw`SELECT to_jsonb(p) r FROM "UserPreferences" p WHERE user_id = ${other}`).toEqual(before);
      const t = await tourOf(me);
      expect(t.skipped).toBe(false);
      expect(t.seen.length).toBeLessThanOrEqual(60);
    });
  });

  it('M1 the migration on 30000 rows rewrites nothing, up, down and up', async () => {
    await prisma.$executeRawUnsafe(`INSERT INTO "User" (id, supabase_id, email, name, role)
      SELECT 'bulk-'||g, 'bulk-'||g, 'bulk-'||g||'@example.test', 'Bulk', 'student' FROM generate_series(1,30000) g`);
    await prisma.$executeRawUnsafe(`INSERT INTO "UserPreferences" (id, user_id, updated_at, tour_seen, tour_skipped_at)
      SELECT 'bulk-'||g, 'bulk-'||g, now(), ARRAY['story'], now() FROM generate_series(1,30000) g`);
    const c = await pg();
    const node = async () => (await c.query(`SELECT relfilenode::text f FROM pg_class WHERE oid='public."UserPreferences"'::regclass`)).rows[0].f;
    const first = await node();
    for (const [name, sql] of [['down', DOWN], ['up', UP], ['up again', UP], ['down', DOWN], ['up', UP]]) {
      const t0 = process.hrtime.bigint();
      await c.query(sql);
      console.log('M1', name, Number(process.hrtime.bigint() - t0) / 1e6, 'ms', await node() === first ? 'same file' : 'REWRITTEN');
    }
    expect(await node()).toBe(first);
    const left = (await c.query(`SELECT count(*)::int n FROM "UserPreferences" WHERE tour_seen = '{}' AND tour_skipped_at IS NULL AND units='imperial' AND user_id LIKE 'bulk-%'`)).rows[0].n;
    expect(left).toBe(30000);
    await c.end();
  });

  it('M2 a long read holds the table: the migration gives up after 5 s, nothing is half, readers behind it wait no longer', async () => {
    const c = await pg();
    await c.query(DOWN);
    const reader = await pg();
    await reader.query('BEGIN');
    await reader.query('SELECT count(*) FROM "UserPreferences"');
    const t0 = Date.now();
    const migration = c.query(UP).then(() => 'went through', (e) => `${e.code} ${e.message}`);
    await new Promise((r) => setTimeout(r, 300));
    const t1 = Date.now();
    const next = pg().then(async (x) => {
      await x.query('SELECT count(*) FROM "UserPreferences"');
      await x.end();
      return Date.now() - t1;
    });
    const said = await migration;
    console.log('M2', said, Date.now() - t0, 'ms; a reader behind it waited', await next, 'ms');
    expect(said).toMatch(/^55P03/);
    await c.query('ROLLBACK');
    expect(await columns()).toEqual([]);
    await reader.query('COMMIT');
    await c.query(UP);
    expect(await columns()).toEqual(['tour_seen', 'tour_skipped_at']);
    await reader.end();
    await c.end();
  }, 60000);

  it('M3 writes that go on while the columns come: the server of main loses none', async () => {
    const c = await pg();
    await c.query(DOWN);
    const people = await Promise.all(Array.from({ length: 8 }, () => person()));
    const oldRaw = await pg(); // main's client names its own columns; the client here knows the two new ones
    let stop = false;
    let n = 0;
    const errs: string[] = [];
    const loop = (async () => {
      while (!stop) {
        for (const id of people) {
          await oldRaw
            .query(
              `INSERT INTO "UserPreferences" (id,user_id,home_modules,notification_cadence,motivational_tone,units,first_day_of_week,updated_at)
               VALUES ($1,$2,ARRAY['hero'],'daily','direct','metric',1,now()) ON CONFLICT (user_id) DO UPDATE SET units='metric', updated_at=now()
               RETURNING id,user_id,units`,
              [randomUUID(), id],
            )
            .then(() => n++, (e) => errs.push(e.message));
        }
      }
    })();
    await new Promise((r) => setTimeout(r, 200));
    await c.query(UP);
    await new Promise((r) => setTimeout(r, 200));
    stop = true;
    await loop;
    console.log('M3 writes', n, 'errors', errs.length);
    expect(errs).toEqual([]);
    for (const id of people) expect(await tourOf(id)).toEqual({ skipped: false, seen: [] });
    await oldRaw.end();
    await c.end();
  });
});
