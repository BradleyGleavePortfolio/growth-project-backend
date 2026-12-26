// @ts-nocheck
/** LS lens, round 1 of growth-project-backend#1436: attacks on a real database. Never merge. */
import { randomUUID } from 'crypto';
import type { AddressInfo } from 'net';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { JwtAuthGuard } from '../../src/auth/auth.guard';
import { RolesGuard } from '../../src/auth/roles.guard';
import { PrismaService } from '../../src/prisma.service';
import { PtmHeuristicService } from '../../src/ptm/ptm-heuristic.service';
import { PtmService } from '../../src/ptm/ptm.service';
import { WeightController } from '../../src/weight/weight.controller';
import { WeightService } from '../../src/weight/weight.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const ONE_URL = liveTestDatabaseUrl(); // connection_limit=1, as the runner gives it
const DB_URL = ONE_URL.replace('connection_limit=1', 'connection_limit=8');
const DAY = 86_400_000;
jest.setTimeout(240_000);
type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

(DB_URL ? describe : describe.skip)('LS 1436: attacks', () => {
  const prisma: Any = new (PrismaService as Any)({
    datasources: { db: { url: DB_URL } },
    log: [{ emit: 'event', level: 'query' }],
  });
  const queries: string[] = [];
  prisma.$on('query', (e: Any) => queries.push(e.query));
  const invalidateForUser = jest.fn();
  const ptm = new PtmService(prisma);
  const weight = new WeightService(prisma, ptm, { invalidateForUser } as Any);
  const now = new PtmHeuristicService(prisma);
  // The reading of main at e141274f, to the letter.
  const old: Any = new PtmHeuristicService(prisma);
  old.evaluateWeightTrendAligned = async (userId: string, at: Date) => {
    const profile = await prisma.userProfile.findUnique({
      where: { user_id: userId },
      select: { goal_type: true },
    });
    if (!profile?.goal_type) return null;
    const since = new Date(at.getTime() - 14 * DAY);
    const rows = await prisma.clientSignal.findMany({
      where: { user_id: userId, signal_type: 'weight_logged', recorded_at: { gte: since } },
      orderBy: { recorded_at: 'desc' },
      take: 3,
      select: { value: true },
    });
    if (rows.length < 2) return null;
    const avg = rows.reduce((s: number, r: Any) => s + r.value, 0) / rows.length;
    const goal = profile.goal_type;
    let aligned = false;
    if (goal === 'fat_loss') aligned = avg < 0;
    else if (goal === 'muscle_gain' || goal === 'performance') aligned = avg > 0;
    else if (goal === 'maintenance') aligned = Math.abs(avg) < 0.5;
    return aligned ? avg : null;
  };

  let app: INestApplication;
  let base = '';
  const [kim, maya, ben] = [randomUUID(), randomUUID(), randomUUID()];
  const people = [maya, ben];

  beforeAll(async () => {
    for (const id of [kim, maya, ben]) {
      await prisma.user.create({
        data: {
          id,
          supabase_id: randomUUID(),
          email: `${id}@example.test`,
          name: 'LS person',
          role: id === kim ? 'coach' : 'student',
          coach_id: id === kim ? null : kim,
          ...(id === kim ? {} : { profile: { create: { goal_type: 'fat_loss' } } }),
        },
      });
    }
    const mod = await Test.createTestingModule({
      controllers: [WeightController],
      providers: [{ provide: WeightService, useValue: weight }],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (ctx: Any) => {
          const req = ctx.switchToHttp().getRequest();
          req.user = { id: req.headers['x-who'], role: 'student' };
          return true;
        },
      })
      .overrideGuard(RolesGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = mod.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.listen(0);
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    jest.useRealTimers();
    await new Promise((r) => setTimeout(r, 300));
    await prisma.weightLog.deleteMany({ where: { user_id: { in: people } } });
    await prisma.clientSignal.deleteMany({ where: { user_id: { in: people } } });
    invalidateForUser.mockClear();
  });
  afterAll(async () => {
    await app.close();
    await prisma.$disconnect();
  });

  const clock = (iso: string) =>
    jest.useFakeTimers({
      now: new Date(iso),
      doNotFake: [
        'hrtime',
        'nextTick',
        'performance',
        'queueMicrotask',
        'setImmediate',
        'clearImmediate',
        'setInterval',
        'clearInterval',
        'setTimeout',
        'clearTimeout',
      ],
    });
  const ymd = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const back = (n: number) => ymd(Date.now() - n * DAY);
  const send = async (who: string, method: string, path: string, body?: string) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-who': who },
      ...(body === undefined ? {} : { body }),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const patch = (who: string, id: string, body: unknown) =>
    send(who, 'PATCH', `/weight/${id}`, JSON.stringify(body));
  const raw = async (id: string) =>
    (
      await prisma.$queryRawUnsafe(
        `SELECT "id","user_id","date"::text AS day,"weight_lbs","notes","logged_at"::text AS logged_at,"client_uuid" FROM "WeightLog" WHERE "id"=$1`,
        id,
      )
    )[0];
  const signalCount = (who: string) => prisma.clientSignal.count({ where: { user_id: who } });
  const until = async (who: string, n: number) => {
    for (let i = 0; i < 200 && (await signalCount(who)) < n; i++)
      await new Promise((r) => setTimeout(r, 20));
    expect(await signalCount(who)).toBe(n);
  };
  const factor = (r: Any) => r.factors.find((f: Any) => f.key === 'weight_trend_aligned');

  /** [the day n days ago, lbs, logged n days ago (default: on that day)], in the order they were logged. */
  type Entry = [number, number, number?];
  const live = async (who: string, entries: Entry[]) => {
    for (const [i, [dayBack, lbs, loggedBack = dayBack]] of entries.entries()) {
      const at = new Date(Date.now() - loggedBack * DAY + i * 1000 - 3_600_000);
      const row: Any = await weight.logWeight(who, { weight_lbs: lbs, date: back(dayBack) });
      await until(who, i + 1);
      await prisma.weightLog.update({ where: { id: row.id }, data: { logged_at: at } });
      const [last] = await prisma.clientSignal.findMany({
        where: { user_id: who },
        orderBy: { recorded_at: 'desc' },
        take: 1000,
      }).then((all: Any[]) => all.filter((s) => s.metadata?.weight_lbs === lbs && !s.metadata?.seen));
      await prisma.clientSignal.update({
        where: { id: last.id },
        data: { recorded_at: at, metadata: { ...last.metadata, seen: i } },
      });
    }
  };
  const goalIs = (who: string, goal_type: string) =>
    prisma.userProfile.update({ where: { user_id: who }, data: { goal_type } });

  it.each<[string, string, Entry[]]>([
    ['1 falling every day', 'fat_loss', [[4, 188], [3, 187.6], [2, 187.1], [1, 186.9], [0, 186.2]]],
    ['2 rising every day', 'fat_loss', [[3, 186], [2, 186.4], [1, 187], [0, 187.2]]],
    ['3 flat', 'fat_loss', [[6, 186.4], [4, 186.4], [2, 186.4], [1, 186.4]]],
    ['4 once a week', 'fat_loss', [[20, 190], [13, 189], [7, 188.5], [1, 187]]],
    ['5 two in the window after a long gap', 'fat_loss', [[90, 200], [5, 190], [2, 191]]],
    ['6 one single weigh-in', 'fat_loss', [[1, 186]]],
    ['7 one in the window, one long ago', 'fat_loss', [[40, 190], [10, 186]]],
    ['8 the first two ever', 'fat_loss', [[3, 187], [1, 186]]],
    ['9 gaining on a plan to gain', 'muscle_gain', [[9, 150], [5, 150.8], [1, 151.5]]],
    ['10 holding', 'maintenance', [[8, 160], [5, 160.3], [3, 159.9], [1, 160.1]]],
    ['11 up and down', 'performance', [[6, 170], [5, 168], [4, 171], [2, 169], [0, 172]]],
    ['12 all older than the window', 'fat_loss', [[40, 190], [30, 189], [20, 188]]],
    ['13 none at all', 'fat_loss', []],
  ])('history %s: the old and the new reading agree', async (_l, goal, entries) => {
    await goalIs(maya, goal);
    await live(maya, entries);
    const [a, b] = [await old.score(maya), await now.score(maya)];
    console.log('HIST', _l, 'old', factor(a)?.observed, 'new', factor(b)?.observed, 'risk', a.riskScore, b.riskScore);
    expect(factor(b) === undefined).toBe(factor(a) === undefined);
    if (factor(a)) expect(factor(b).observed).toBeCloseTo(factor(a).observed, 9);
    expect(b.riskScore).toBeCloseTo(a.riskScore, 9);
    expect(b.factors.map((f: Any) => [f.key, f.label, f.contribution])).toEqual(
      a.factors.map((f: Any) => [f.key, f.label, f.contribution]),
    );
  });

  it.each<[string, Entry[], number | undefined]>([
    // Fri 190, Tue 187, then Monday's (188) sent late, on Tuesday evening.
    ['a waiting weigh-in sent after a newer one', [[4, 190, 4], [0, 187, 0], [1, 188, 0]], -1],
    ['a year of old days typed in today', [[30, 200, 0], [25, 198, 0], [20, 196, 0]], undefined],
    ['two on one day', [[3, 188, 3], [1, 186, 1], [1, 187, 1]], undefined],
    ['one dated next month', [[3, 188, 3], [1, 186, 1], [-30, 150, 0]], -1],
  ])('where they differ: %s', async (_l, entries, observed) => {
    await goalIs(maya, 'fat_loss');
    await live(maya, entries);
    const [a, b] = [await old.score(maya), await now.score(maya)];
    console.log('DIFF', _l, 'old', factor(a)?.observed, 'new', factor(b)?.observed);
    if (_l === 'two on one day') expect(factor(b)?.observed).toBeCloseTo((-2 + 1 + 0) / 3, 9);
    else if (observed === undefined) expect(factor(b)).toBeUndefined();
    else expect(factor(b)?.observed).toBeCloseTo(observed, 9);
  });

  it('the number of queries of the whole score is the same, and the weigh-ins are read once', async () => {
    await goalIs(maya, 'fat_loss');
    await live(maya, [[4, 188], [2, 187], [1, 186]]);
    const count = async (svc: Any) => {
      await new Promise((r) => setTimeout(r, 100));
      queries.length = 0;
      await svc.score(maya);
      await new Promise((r) => setTimeout(r, 100));
      return [...queries];
    };
    const [a, b] = [await count(old), await count(now)];
    console.log('QUERIES old', a.length, 'new', b.length, b.filter((q) => q.includes('WeightLog')));
    expect(b.length).toBe(a.length);
    expect(b.filter((q) => q.includes('"WeightLog"'))).toHaveLength(1);
  });

  it('no form but a real day gets through HTTP, and nothing is written', async () => {
    const row: Any = await weight.logWeight(maya, { weight_lbs: 186.4, date: back(3), notes: 'n' });
    const before = await raw(row.id);
    const d = back(5);
    const bodies = [
      `{"date":"${d}\\n"}`, `{"date":"\\n${d}"}`, `{"date":"${d} "}`, `{"date":"${d}T00:00:00Z"}`, `{"date":"${d}T"}`,
      `{"date":"+${d}"}`, `{"date":"-${d}"}`, `{"date":"${d.replace(/-/g, '\\u2010')}"}`, `{"date":"${d.replace('2', '\\uff12')}"}`,
      `{"date":"${d.slice(0, 7)}"}`, `{"date":"${d.slice(0, 4)}"}`, `{"date":"2026-W41-2"}`, `{"date":"2026-280"}`,
      `{"date":["${d}"]}`, `{"date":{"0":"${d}"}}`, `{"date":{"toString":"${d}"}}`, `{"date":true}`, `{"date":0}`, `{"date":20261006}`,
      `{"date":null}`, `{"date":""}`, `{"date":"now"}`, `{"date":"today"}`, `{"date":"infinity"}`, `{"date":"epoch"}`, `{"date":"0000-01-01"}`,
      `{"date":"0001-01-01"}`, `{"date":"2025-02-29"}`, `{"date":"2026-04-31"}`, `{"date":"2026-00-10"}`, `{"date":"2026-10-32"}`,
      `{"date":"1900-02-29"}`, `{"date":"9999-12-31"}`, `{"date":"1970-01-01"}`, `{}`, `[]`, `{"date":"${d}","id":"x"}`,
      `{"date":"${d}","user_id":"${ben}"}`, `{"date":"${d}","logged_at":"${d}T00:00:00Z"}`, `{"date":"${d}","client_uuid":"k"}`,
      `{"date":"${d}","weight_lbs":null}`, `{"date":"${d}","weight_lbs":2000}`, `[{"date":"${d}"}]`,
      `{"Date":"${d}"}`, `{"date":"${d}","weight_lbs":"186"}`,
    ];
    const seen: string[] = [];
    for (const body of bodies) {
      const res = await send(maya, 'PATCH', `/weight/${row.id}`, body);
      seen.push(`${body} -> ${res.status} ${JSON.stringify(res.body.message)}`);
      if (res.status !== 400) seen.push(`!!!! ${body}`);
    }
    console.log('FORMS\n' + seen.join('\n'));
    expect(seen.filter((s) => s.startsWith('!!!!'))).toEqual([]);
    expect(await raw(row.id)).toEqual(before);
    expect(invalidateForUser).toHaveBeenCalledTimes(1); // the save alone
    const odd = await send(maya, 'PATCH', `/weight/${row.id}`, `{"notes":"n","__proto__":{"user_id":"${ben}"},"constructor":{"user_id":"${ben}"}}`);
    console.log('PROTO', odd);
    expect((await raw(row.id)).user_id).toBe(maya);
  });

  it("another client's, a gone and a made-up row: one 404 for every body, nothing written", async () => {
    const mine: Any = await weight.logWeight(maya, { weight_lbs: 186.4, date: back(3), notes: 'n', client_uuid: randomUUID() });
    const gone: Any = await weight.logWeight(ben, { weight_lbs: 200, date: back(3) });
    expect((await send(ben, 'DELETE', `/weight/${gone.id}`)).status).toBe(204);
    const before = await raw(mine.id);
    invalidateForUser.mockClear();
    const answers = new Set<string>();
    for (const id of [mine.id, gone.id, randomUUID(), 'made-up', mine.client_uuid, "x' OR '1'='1", mine.id.toUpperCase()])
      for (const body of [{ date: back(2) }, { weight_lbs: 150 }, { notes: null }, { date: back(2), weight_lbs: 150, notes: 'x' }])
        answers.add(JSON.stringify(await patch(ben, encodeURIComponent(id), body)));
    // A wrong body answers the same for the caller's own row and another's: no way to tell that a row is there.
    const wrong = await Promise.all([mine.id, 'made-up'].map((id) => patch(ben, id, { date: '9999-01-01' })));
    expect(wrong[0]).toEqual(wrong[1]);
    console.log('404', [...answers], wrong[0]);
    expect([...answers]).toHaveLength(1);
    expect([...answers][0]).toContain('"status":404');
    expect((await send(ben, 'DELETE', `/weight/${mine.id}`)).status).toBe(404);
    expect(await raw(mine.id)).toEqual(before);
    expect(invalidateForUser).not.toHaveBeenCalled();
    const nul = await patch(maya, '%00', { date: back(2) });
    console.log('NUL', nul);
  });

  it('the answer is the row of the history, and id, logged_at, key and owner stay', async () => {
    const key = randomUUID();
    const saved = await send(maya, 'POST', '/weight', JSON.stringify({ weight_lbs: 187.4, date: back(0), notes: 'late', client_uuid: key }));
    expect(saved.status).toBe(201);
    await until(maya, 1);
    const before = await raw(saved.body.id);
    const moved = await patch(maya, saved.body.id, { weight_lbs: 186.4, date: back(1), notes: null });
    expect(moved.status).toBe(200);
    expect(await raw(saved.body.id)).toEqual({ ...before, weight_lbs: 186.4, day: back(1), notes: null });
    const hist = await send(maya, 'GET', '/weight/history?days=3650');
    expect(hist.body.logs).toEqual([moved.body]);
    console.log('SHAPE', moved.body);
    // The same key again, with the first body, with another day and with none.
    for (const body of [
      { weight_lbs: 187.4, date: back(0), notes: 'late', client_uuid: key },
      { weight_lbs: 150, date: back(9), client_uuid: key },
      { weight_lbs: 150, client_uuid: key },
    ])
      expect((await send(maya, 'POST', '/weight', JSON.stringify(body))).body).toEqual(moved.body);
    expect((await send(ben, 'POST', '/weight', JSON.stringify({ weight_lbs: 150, client_uuid: key }))).status).toBe(404);
    expect(await prisma.weightLog.count({ where: { user_id: { in: people } } })).toBe(1);
    await new Promise((r) => setTimeout(r, 200));
    expect(await signalCount(maya)).toBe(1);
  });

  it('POST still takes what a phone kept: any day, an hour in it, far back and ahead', async () => {
    for (const date of ['2001-01-01', '2030-01-01', '2026-10-06T23:30:00-10:00', '1999-12-31T00:00:00.000Z']) {
      const res = await send(maya, 'POST', '/weight', JSON.stringify({ weight_lbs: 180, date }));
      console.log('POST', date, res.status, res.body?.date);
      expect(res.status).toBe(201);
    }
    expect((await send(maya, 'POST', '/weight', JSON.stringify({ weight_lbs: 180 }))).status).toBe(201);
  });

  it.each<[string, string, string, string, string]>([
    // the clock, the zone, its today, the last day taken, the first day not taken
    ['2026-10-07T08:30:00.000Z', 'Honolulu 22:30', '2026-10-06', '2026-10-07', '2026-10-08'],
    ['2026-10-07T03:50:00.000Z', 'New York 23:50', '2026-10-06', '2026-10-07', '2026-10-08'],
    ['2026-10-06T10:10:00.000Z', 'Kiritimati 00:10', '2026-10-07', '2026-10-07', '2026-10-08'],
    ['2026-10-06T09:59:59.999Z', 'Kiritimati 23:59', '2026-10-06', '2026-10-06', '2026-10-07'],
    ['2028-02-28T10:00:00.000Z', 'Kiritimati, a leap day begins', '2028-02-29', '2028-02-29', '2028-03-01'],
    ['2026-12-31T10:00:00.000Z', 'Kiritimati, a year begins', '2027-01-01', '2027-01-01', '2027-01-02'],
  ])('at %s (%s) its today is stored as that day, and the trend counts what PATCH takes', async (iso, _z, today, last, first) => {
    clock(iso);
    await goalIs(maya, 'fat_loss');
    const oldest = ymd(Date.now() - 3650 * DAY);
    const a: Any = await weight.logWeight(maya, { weight_lbs: 186.4, date: ymd(Date.now() - 2 * DAY) });
    const b: Any = await weight.logWeight(maya, { weight_lbs: 188, date: ymd(Date.now() - 5 * DAY) });
    for (const day of [today, last]) {
      expect((await patch(maya, a.id, { date: day })).status).toBe(200);
      expect((await raw(a.id)).day).toBe(day);
      expect(factor(await now.score(maya))?.observed).toBeCloseTo(-0.8, 9);
    }
    expect(await patch(maya, a.id, { date: first })).toMatchObject({ status: 400, body: { message: 'A weigh-in cannot lie in the future.' } });
    // One that POST put there does not count yet.
    await prisma.weightLog.update({ where: { id: a.id }, data: { date: new Date(first) } });
    expect(factor(await now.score(maya))).toBeUndefined();
    // The far end: taken, stored as that day, and still in the history the phone reads.
    expect((await patch(maya, b.id, { date: oldest })).status).toBe(200);
    expect((await raw(b.id)).day).toBe(oldest);
    expect((await send(maya, 'GET', '/weight/history?days=3650')).body.logs.map((r: Any) => r.id)).toContain(b.id);
    expect(await patch(maya, b.id, { date: ymd(Date.now() - 3651 * DAY) })).toMatchObject({ status: 400, body: { message: 'A weigh-in cannot be older than ten years.' } });
  });

  it.each(['Pacific/Honolulu', 'Pacific/Kiritimati'])('a session of Postgres in %s stores and reads the same day', async (tz) => {
    const one: Any = new (PrismaService as Any)({
      datasources: { db: { url: ONE_URL } },
    });
    await one.$executeRawUnsafe(`SET TIME ZONE '${tz}'`);
    const svc = new WeightService(one, ptm, { invalidateForUser } as Any);
    await goalIs(maya, 'fat_loss');
    const a: Any = await svc.logWeight(maya, { weight_lbs: 186, date: back(1) });
    await svc.logWeight(maya, { weight_lbs: 188, date: back(14) });
    await svc.updateWeight(maya, a.id, { date: back(2) });
    expect((await raw(a.id)).day).toBe(back(2));
    expect(factor(await new PtmHeuristicService(one).score(maya))?.observed).toBeCloseTo(-1, 9);
    await one.$disconnect();
  });

  it('two corrections, a correction and a removal, a correction and a resend, all at once', async () => {
    const tally: Record<string, number> = {};
    for (let i = 0; i < 25; i++) {
      const key = randomUUID();
      const post = { weight_lbs: 200, date: back(3), client_uuid: key };
      const row = (await send(maya, 'POST', '/weight', JSON.stringify(post))).body;
      const [p, q, r] = await Promise.all([
        patch(maya, row.id, { date: back(4) }),
        patch(maya, row.id, { weight_lbs: 186 }),
        send(maya, 'POST', '/weight', JSON.stringify(post)),
      ]);
      expect([p.status, q.status, r.status, r.body.id]).toEqual([200, 200, 201, row.id]);
      expect(await raw(row.id)).toMatchObject({ day: back(4), weight_lbs: 186, client_uuid: key });
      const [u, d] = await Promise.all([patch(maya, row.id, { date: back(5) }), send(maya, 'DELETE', `/weight/${row.id}`)]);
      const k = `patch ${u.status} delete ${d.status}`;
      tally[k] = (tally[k] ?? 0) + 1;
      expect(d.status).toBe(204);
      expect([200, 404]).toContain(u.status);
      if (u.status === 200) expect(u.body.id).toBe(row.id);
      expect(await raw(row.id)).toBeUndefined();
    }
    console.log('RACE', tally);
    await until(maya, 25);
    expect(await prisma.weightLog.count({ where: { user_id: maya } })).toBe(0);
  });

  it('Maya with a mistake and its mend reads as Ben without, over many random lives', async () => {
    let seed = 1436;
    const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    let fired = 0;
    for (let n = 0; n < 40; n++) {
      const goal = ['fat_loss', 'muscle_gain', 'performance', 'maintenance'][n % 4];
      await goalIs(maya, goal);
      await goalIs(ben, goal);
      const right = Array.from({ length: 1 + Math.floor(rnd() * 6) }, (_x, i) => ({
        day: Math.floor(rnd() * 20), lbs: Math.round((186 + (rnd() - 0.5) * 6) * 10) / 10, i,
      }));
      for (const r of right) {
        await weight.logWeight(ben, { weight_lbs: r.lbs, date: back(r.day) });
        const kind = Math.floor(rnd() * 4);
        const wrong: Any = await weight.logWeight(maya, {
          weight_lbs: kind === 1 ? r.lbs + 100 : r.lbs,
          date: back(kind === 2 ? Math.floor(rnd() * 20) : r.day),
        });
        if (kind === 3) {
          const extra: Any = await weight.logWeight(maya, { weight_lbs: 300, date: back(Math.floor(rnd() * 20)) });
          await weight.deleteWeight(maya, extra.id);
        } else if (kind) await weight.updateWeight(maya, wrong.id, { weight_lbs: r.lbs, date: back(r.day) });
      }
      const [m, b] = [factor(await now.score(maya)), factor(await now.score(ben))];
      expect(m).toEqual(b);
      if (b) fired++;
      await prisma.weightLog.deleteMany({ where: { user_id: { in: people } } });
    }
    console.log('RANDOM fired', fired, 'of 40');
    expect(fired).toBeGreaterThan(5);
  });
});
