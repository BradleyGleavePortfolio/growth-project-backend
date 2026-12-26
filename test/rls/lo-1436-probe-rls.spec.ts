/** LO lens probe for #1436. Throwaway, never merged. */
import { randomUUID } from 'crypto';
import type { AddressInfo } from 'net';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { JwtAuthGuard } from '../../src/auth/auth.guard';
import { RolesGuard } from '../../src/auth/roles.guard';
import { HttpExceptionFilter } from '../../src/filters/http-exception.filter';
import { HolisticInsightsService } from '../../src/insights/holistic-insights.service';
import { isoWeekKey } from '../../src/common/correlation/pearson';
import { PrismaService } from '../../src/prisma.service';
import { PtmHeuristicService as OldHeuristic } from '../../src/ptm/lo-old-heuristic.service';
import { PtmHeuristicService } from '../../src/ptm/ptm-heuristic.service';
import { PtmRecomputeService } from '../../src/ptm/ptm-recompute.service';
import { PtmWeightedService } from '../../src/ptm/ptm-weighted.service';
import { PtmService } from '../../src/ptm/ptm.service';
import { TimelineService } from '../../src/timeline/timeline.service';
import { WeightController } from '../../src/weight/weight.controller';
import { WeightService } from '../../src/weight/weight.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
jest.setTimeout(120_000);
const DAY = 86_400_000;
const say = (...a: unknown[]) => process.stdout.write(`LO> ${a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')}\n`);
const ymd = (ms: number) => new Date(ms).toISOString().slice(0, 10);

(DB_URL ? describe : describe.skip)('LO probe 1436', () => {
  const prisma: any = new PrismaService({
    datasources: { db: { url: DB_URL } },
    log: [{ emit: 'event', level: 'query' }],
  } as any);
  let queries = 0;
  prisma.$on('query', () => { queries++; });
  const ptm = new PtmService(prisma);
  const weight = new WeightService(prisma, ptm, { invalidateForUser: jest.fn() } as any);
  const now = new PtmHeuristicService(prisma);
  const old = new OldHeuristic(prisma);
  const kim = randomUUID();
  let app: INestApplication;
  let base = '';

  const person = async (goal: string, target?: number) => {
    const id = randomUUID();
    await prisma.user.create({
      data: {
        id, supabase_id: randomUUID(), email: `${id}@example.test`, name: 'Maya', role: 'student', coach_id: kim,
        created_at: new Date('2025-01-01T00:00:00Z'),
        profile: { create: { goal_type: goal, target_weight_lbs: target ?? null } },
      },
    });
    return id;
  };
  const http = async (who: string, method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-who': who },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    const text = await res.text();
    const json = text ? JSON.parse(text) : null;
    if (json && typeof json === 'object') { delete json.timestamp; delete json.path; delete json.request_id; delete json.requestId; }
    return { status: res.status, json };
  };
  const raw = async (id: string) =>
    (await prisma.$queryRawUnsafe(
      `SELECT xmin::text AS xmin, "id", "user_id", "date"::text AS date, "weight_lbs", "notes", "logged_at"::text AS logged_at, "client_uuid" FROM "WeightLog" WHERE "id" = $1`, id,
    ))[0];
  const signalCount = async (who: string, n: number) => {
    for (let i = 0; i < 200; i++) {
      const c = await prisma.clientSignal.count({ where: { user_id: who } });
      if (c >= n) return c;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('signals missing');
  };

  beforeAll(async () => {
    await prisma.user.create({ data: { id: kim, supabase_id: randomUUID(), email: `${kim}@example.test`, name: 'Kim', role: 'coach' } });
    const mod = await Test.createTestingModule({
      controllers: [WeightController],
      providers: [{ provide: WeightService, useValue: weight }],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: (c: any) => { const r = c.switchToHttp().getRequest(); r.user = { id: r.headers['x-who'], role: 'student' }; return true; } })
      .overrideGuard(RolesGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = mod.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => { await app?.close(); await prisma.$disconnect(); });

  it('A clocks of Honolulu, New York and Kiritimati, over HTTP, and what Postgres stores', async () => {
    const maya = await person('fat_loss');
    const made = (await http(maya, 'POST', '/weight', { weight_lbs: 186.4, date: '2026-10-06' })).json;
    const out: unknown[] = [];
    for (const [place, instant, today, tomorrow, after] of [
      ['Honolulu 22:30 on 10-06', '2026-10-07T08:30:00Z', '2026-10-06', '2026-10-07', '2026-10-08'],
      ['New York 23:59 on 10-06', '2026-10-07T03:59:00Z', '2026-10-06', '2026-10-07', '2026-10-08'],
      ['New York 00:10 on 10-07', '2026-10-07T04:10:00Z', '2026-10-07', '2026-10-08', '2026-10-09'],
      ['Kiritimati 00:10 on 10-08', '2026-10-07T10:10:00Z', '2026-10-08', '2026-10-09', '2026-10-10'],
      ['Kiritimati 23:59 on 10-07', '2026-10-07T09:59:00Z', '2026-10-07', '2026-10-08', '2026-10-09'],
    ]) {
      const spy = jest.spyOn(Date, 'now').mockReturnValue(Date.parse(instant));
      const oldest = ymd(Date.parse(instant) - 3650 * DAY);
      const older = ymd(Date.parse(instant) - 3651 * DAY);
      const row: Record<string, unknown> = { place };
      for (const [k, d] of [['today', today], ['tomorrow', tomorrow], ['dayAfter', after], ['oldest', oldest], ['older', older]]) {
        const r = await http(maya, 'PATCH', `/weight/${made.id}`, { date: d });
        const kept = (await raw(made.id)).date;
        row[k] = `${d} ${r.status}${r.status === 200 ? '' : ' ' + r.json.message} stored=${kept}`;
        if (r.status === 200) expect(kept).toBe(d);
      }
      expect(row.today).toContain(' 200');
      spy.mockRestore();
      out.push(row);
    }
    out.forEach((o) => say('A', o));
    const answer = await http(maya, 'PATCH', `/weight/${made.id}`, { date: ymd(Date.now()) });
    const hist = await http(maya, 'GET', '/weight/history?days=30');
    say('A answer', answer, 'history row', hist.json.logs[0]);
    expect(hist.json.logs[0]).toEqual(answer.json);
  });

  it('B every form of the field, over HTTP', async () => {
    const maya = await person('fat_loss');
    const row = (await http(maya, 'POST', '/weight', { weight_lbs: 186.4, date: ymd(Date.now() - 3 * DAY), client_uuid: randomUUID() })).json;
    const before = await raw(row.id);
    const bodies: unknown[] = [
      {}, { date: null }, { date: '' }, { date: '2026-02-29' }, { date: '2026-02-30' }, { date: '2026-10-06T00:00:00Z' }, { date: '2026-10-06\n' }, { date: '+002026-10-06' },
      { date: '-2026-10-06' }, { date: 'today' }, { date: '2026-W40-2' }, { date: '2026-280' }, { date: '20261006' }, { date: '0000-01-01' }, { date: '0100-01-01' },
      { date: { $date: '2026-10-06' } }, { date: ['2026-10-06'] }, { date: true }, { date: 20261006 }, { date: '\u0662\u0660\u0662\u0666-10-06' }, { date: '2026-10-06', logged_at: '2026-10-06' },
      { date: '2026-10-06', client_uuid: 'x' }, { date: '2026-10-06', user_id: kim }, { date: '2026-10-06', id: 'x' }, { date: '9999-12-31' }, { date: '2026-10-06', weight_lbs: 0 },
      '[]', '[{"date":"2026-10-06"}]', 'null', '"2026-10-06"', '{"date":"2026-10-06","__proto__":{"user_id":"x"}}',
    ];
    for (const b of bodies) {
      const r = await http(maya, 'PATCH', `/weight/${row.id}`, b);
      say('B', typeof b === 'string' ? b : JSON.stringify(b), r.status, r.json?.message ?? r.json?.date);
    }
    const after = await raw(row.id);
    say('B xmin before/after', before.xmin, after.xmin, after.date);
  });

  it('C 404 alike, nothing written; the row stays itself; a resend changes nothing', async () => {
    const maya = await person('fat_loss');
    const ben = await person('fat_loss');
    const key = randomUUID();
    const row = (await http(maya, 'POST', '/weight', { weight_lbs: 286.4, date: ymd(Date.now()), notes: 'late', client_uuid: key })).json;
    const gone = (await http(ben, 'POST', '/weight', { weight_lbs: 200 })).json;
    expect((await http(ben, 'DELETE', `/weight/${gone.id}`)).status).toBe(204);
    const before = await raw(row.id);
    const answers = new Set<string>();
    for (const id of [row.id, gone.id, 'made-up', randomUUID(), '..%2F..', '%27%20OR%201=1', 'history']) {
      for (const body of [{ date: ymd(Date.now() - DAY) }, { weight_lbs: 100 }, { notes: null }, { date: ymd(Date.now() - DAY), weight_lbs: 100, notes: 'x' }]) {
        const r = await http(ben, 'PATCH', `/weight/${id}`, body);
        answers.add(JSON.stringify(r));
      }
      answers.add(JSON.stringify(await http(ben, 'DELETE', `/weight/${id}`)));
      // a bad day answers the same whoever owns the row
      const bad = await http(ben, 'PATCH', `/weight/${id}`, { date: '1999-01-01' });
      expect(bad.status).toBe(400);
    }
    say('C answers', [...answers]);
    expect(answers.size).toBe(1);
    expect(await raw(row.id)).toEqual(before);
    const moved = await http(maya, 'PATCH', `/weight/${row.id}`, { date: ymd(Date.now() - DAY), weight_lbs: 186.4 });
    const stands = await raw(row.id);
    expect({ ...stands, xmin: 0 }).toEqual({ ...before, xmin: 0, date: ymd(Date.now() - DAY), weight_lbs: 186.4 });
    await signalCount(maya, 1);
    const again = await http(maya, 'POST', '/weight', { weight_lbs: 286.4, date: ymd(Date.now()), notes: 'late', client_uuid: key });
    expect(again.json).toEqual(moved.json);
    await new Promise((r) => setTimeout(r, 300));
    expect(await raw(row.id)).toEqual(stands);
    expect(await prisma.clientSignal.count({ where: { user_id: maya } })).toBe(1);
    expect(await prisma.weightLog.count({ where: { user_id: maya } })).toBe(1);
    const foreign = await http(ben, 'POST', '/weight', { weight_lbs: 1000, client_uuid: key });
    say('C another member sends the key', foreign);
  });

  it('D ten and more histories, the old reading against the new', async () => {
    const NOW = new Date('2026-12-20T04:00:00Z'); // the nightly run
    type Ev = [at: string, date: string, lbs: number];
    // at = instant of the save, date = the day the phone sends
    const daily = (from: number, to: number, hourZ: string, f: (n: number) => number, shift = 0): Ev[] => {
      const r: Ev[] = [];
      for (let b = from; b >= to; b--) {
        const d = ymd(NOW.getTime() - b * DAY);
        r.push([`${d}T${hourZ}:00Z`, ymd(Date.parse(`${d}T00:00:00Z`) + shift * DAY), f(from - b)]);
      }
      return r;
    };
    const cases: [string, string, Ev[], 'same' | 'may differ'][] = [
      ['1 New York 7 AM daily, falling', 'fat_loss', daily(12, 1, '12:00', (n) => 190 - 0.3 * n), 'same'],
      ['2 weekly, falling', 'fat_loss', [28, 21, 14, 7, 1].map((b, i): Ev => [`${ymd(NOW.getTime() - b * DAY)}T12:00:00Z`, ymd(NOW.getTime() - b * DAY), 200 - i]), 'same'],
      ['3 one only', 'fat_loss', daily(3, 3, '12:00', () => 190), 'same'],
      ['4 two only, the first ever', 'fat_loss', [...daily(9, 9, '12:00', () => 190), ...daily(2, 2, '12:00', () => 188)], 'same'],
      ['5 one lately, one 90 days ago', 'fat_loss', [...daily(90, 90, '12:00', () => 210), ...daily(2, 2, '12:00', () => 188)], 'same'],
      ['6 90 days ago, then two', 'fat_loss', [...daily(90, 90, '12:00', () => 210), ...daily(4, 3, '12:00', (n) => 188 + n)], 'same'],
      ['7 muscle gain with noise', 'muscle_gain', daily(10, 1, '12:00', (n) => 150 + 0.4 * n + (n % 2 ? -0.7 : 0.7)), 'same'],
      ['8 maintenance', 'maintenance', daily(10, 1, '12:00', (n) => 150 + (n % 3) * 0.3), 'same'],
      ['9 rising, wants to lose', 'fat_loss', daily(10, 1, '12:00', (n) => 180 + n), 'same'],
      ['10 performance every day', 'performance', daily(8, 1, '12:00', (n) => 160 + 0.1 * n), 'same'],
      ['11 Sydney 8 AM, the day ahead of UTC', 'fat_loss', daily(8, 1, '21:00', (n) => 180 - 0.2 * n, 1), 'same'],
      ['12 Los Angeles 9 PM, the day behind UTC', 'fat_loss', daily(8, 1, '05:00', (n) => 180 - 0.2 * n, -1), 'same'],
      ['13 long quiet: all older than 14 days', 'fat_loss', daily(40, 20, '12:00', (n) => 190 - n), 'same'],
      ['14 three on one day', 'fat_loss', [...daily(5, 5, '12:00', () => 190), ['2026-12-17T12:00:00Z', '2026-12-17', 189], ['2026-12-17T17:00:00Z', '2026-12-17', 191], ['2026-12-17T23:00:00Z', '2026-12-17', 192]], 'may differ'],
      ['15 Monday remembered on Wednesday', 'fat_loss', [['2026-12-13T12:00:00Z', '2026-12-13', 190], ['2026-12-16T12:00:00Z', '2026-12-16', 187], ['2026-12-16T12:05:00Z', '2026-12-14', 189]], 'may differ'],
      ['16 a paper notebook typed in today', 'fat_loss', [['2026-12-19T12:00:00Z', '2026-09-20', 210], ['2026-12-19T12:01:00Z', '2026-10-20', 205], ['2026-12-19T12:02:00Z', '2026-11-20', 200], ['2026-12-19T12:03:00Z', '2026-12-19', 195]], 'may differ'],
      ['17 the edge: Los Angeles 9 PM 14 days back', 'fat_loss', [['2026-12-06T05:00:00Z', '2026-12-05', 190], ['2026-12-18T12:00:00Z', '2026-12-18', 188]], 'may differ'],
      ['18 the edge: 7 PM New York 14 days back by hour', 'fat_loss', [['2026-12-06T00:30:00Z', '2026-12-05', 191], ['2026-12-06T03:00:00Z', '2026-12-06', 190], ['2026-12-18T12:00:00Z', '2026-12-18', 188]], 'may differ'],
      ['19 a day in 2027', 'fat_loss', [['2026-12-10T12:00:00Z', '2026-12-10', 190], ['2026-12-12T12:00:00Z', '2027-12-12', 189], ['2026-12-14T12:00:00Z', '2026-12-14', 188]], 'may differ'],
    ];
    const bad: string[] = [];
    for (const [name, goal, events, expected] of cases) {
      const who = await person(goal);
      const known = new Set<string>();
      for (const [i, [at, date, lbs]] of events.entries()) {
        const row: any = await weight.logWeight(who, { weight_lbs: lbs, date });
        await signalCount(who, i + 1);
        const sig = (await prisma.clientSignal.findMany({ where: { user_id: who }, select: { id: true } })).find((s: any) => !known.has(s.id));
        known.add(sig.id);
        await prisma.clientSignal.update({ where: { id: sig.id }, data: { recorded_at: new Date(at) } });
        await prisma.weightLog.update({ where: { id: row.id }, data: { logged_at: new Date(at) } });
      }
      const o = await (old as any).evaluateWeightTrendAligned(who, NOW);
      const n = await (now as any).evaluateWeightTrendAligned(who, NOW);
      const same = o === n || (o !== null && n !== null && Math.abs(o - n) < 1e-9);
      say('D', name, 'old', o, 'new', n, same ? 'SAME' : 'DIFFERENT');
      if (!same && expected === 'same') bad.push(name);
    }
    expect(bad).toEqual([]);
  });

  it('E the edges of the trend on the database, and the number of queries', async () => {
    const maya = await person('fat_loss');
    await weight.logWeight(maya, { weight_lbs: 190, date: '2026-12-10' });
    const b: any = await weight.logWeight(maya, { weight_lbs: 188, date: '2026-12-21' });
    const at = (iso: string) => (now as any).evaluateWeightTrendAligned(maya, new Date(iso));
    say('E 12-21 seen from 12-20T09:59:59Z / 10:00Z', await at('2026-12-20T09:59:59Z'), await at('2026-12-20T10:00:00Z'));
    say('E 12-10 seen on 12-24T23:59Z / 12-25T00:00Z', await at('2026-12-24T23:59:59Z'), await at('2026-12-25T00:00:00Z'));
    void b;
    await signalCount(maya, 2);
    queries = 0; await old.score(maya); await new Promise((r) => setTimeout(r, 100)); const q1 = queries;
    queries = 0; await now.score(maya); await new Promise((r) => setTimeout(r, 100)); const q2 = queries;
    say('E queries of one score, old', q1, 'new', q2);
    expect(q2).toBe(q1);
    const plan = await prisma.$queryRawUnsafe(`EXPLAIN SELECT "date","weight_lbs" FROM "WeightLog" WHERE "user_id"='${maya}' AND "date" <= '2026-12-21' ORDER BY "date" DESC, "logged_at" DESC, "id" DESC LIMIT 4`);
    say('E plan', plan);
  });

  it('F where the wrong number still stands after the mend, in every table', async () => {
    const maya = await person('fat_loss', 180);
    const ana = await person('fat_loss', 180);
    const recompute = new PtmRecomputeService(prisma, now, new PtmWeightedService(prisma));
    const d = (b: number) => ymd(Date.now() - b * DAY);
    await http(maya, 'POST', '/weight', { weight_lbs: 186.8, date: d(5) });
    const wrong = (await http(maya, 'POST', '/weight', { weight_lbs: 283.7, date: d(1), notes: 'after lunch' })).json;
    await recompute.recomputeOne(maya);
    expect((await http(maya, 'PATCH', `/weight/${wrong.id}`, { weight_lbs: 186.4, date: d(2) })).status).toBe(200);
    await http(maya, 'POST', '/weight', { weight_lbs: 186, date: d(1) });
    await http(ana, 'POST', '/weight', { weight_lbs: 186.8, date: d(5) });
    await http(ana, 'POST', '/weight', { weight_lbs: 186.4, date: d(2) });
    await http(ana, 'POST', '/weight', { weight_lbs: 186, date: d(1) });
    await signalCount(maya, 3); await signalCount(ana, 3);
    const m = await recompute.recomputeOne(maya); const a = await recompute.recomputeOne(ana);
    expect(m.factors).toEqual(a.factors); expect(m.risk_score).toBe(a.risk_score);
    say('F Maya', m.factors, 'old engine would say', (await old.score(maya)).factors.find((f) => f.key === 'weight_trend_aligned') ?? null);
    const tables = await prisma.$queryRawUnsafe(`SELECT table_name::text AS t FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'`);
    const hits: string[] = [];
    for (const { t } of tables) {
      const [{ n }] = await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM public."${t}" x WHERE x::text LIKE '%283.7%' OR x::text LIKE '%96.8%' OR x::text LIKE '%97.%'`);
      if (n) hits.push(`${t}:${n}`);
    }
    say('F tables with the old number or its difference', hits);
    const tl = await new TimelineService(prisma).getTimeline(maya, { lanes: ['body'] } as any);
    say('F timeline', tl.events.map((e: any) => `${e.at.slice(0, 10)} ${e.title}`));
    expect(JSON.stringify(tl)).not.toContain('283');
  });

  it('G the insights: a kept answer after a mend', async () => {
    const maya = await person('fat_loss');
    const weeks = [0, 1, 2, 3, 4, 5].map((w) => Date.now() - (w * 7 + 1) * DAY);
    const lbs = [186, 187, 188, 189, 190, 191];
    const finance: any = {
      isConfigured: () => true,
      fetchSummary: async () => ({ kind: 'ok', data: { generated_at: '', weeks: weeks.map((t, i) => ({ weekKey: isoWeekKey(new Date(t)), savings_rate_pct: 20 + i, spending_kusd: 1, debt_to_income: 0.2 })) } }),
    };
    let wrong = '';
    for (const [i, t] of weeks.entries()) {
      const r: any = await weight.logWeight(maya, { weight_lbs: i === 0 ? 286 : lbs[i], date: ymd(t) });
      if (i === 0) wrong = r.id;
    }
    const svc = new HolisticInsightsService(prisma, finance);
    const line = (e: any) => e.insights.map((x: any) => x.text);
    say('G before the mend', line(await svc.generateForUser(maya)));
    expect((await http(maya, 'PATCH', `/weight/${wrong}`, { weight_lbs: 186 })).status).toBe(200);
    say('G after the mend, as the phone asks', line(await svc.generateForUser(maya)));
    say('G after the mend, forced', line(await svc.generateForUser(maya, { force: true })));
  });

  it('H two on one day: the order of the history when the earlier one is mended or moved', async () => {
    const maya = await person('fat_loss');
    const d = ymd(Date.now() - 2 * DAY);
    const am = (await http(maya, 'POST', '/weight', { weight_lbs: 180, date: d })).json;
    const pm = (await http(maya, 'POST', '/weight', { weight_lbs: 183, date: d })).json;
    const order = async () => (await http(maya, 'GET', '/weight/history?days=30')).json.logs.map((r: any) => (r.id === am.id ? 'AM' : r.id === pm.id ? 'PM' : '?')).join(' ');
    const seen = [await order()];
    await http(maya, 'PATCH', `/weight/${am.id}`, { weight_lbs: 180.2 }); seen.push('number mended: ' + (await order()));
    await http(maya, 'PATCH', `/weight/${am.id}`, { date: ymd(Date.now() - 3 * DAY) });
    await http(maya, 'PATCH', `/weight/${am.id}`, { date: d }); seen.push('moved away and back: ' + (await order()));
    say('H', seen);
  });

  it('I a move, a mend and a removal at once, forty times', async () => {
    const maya = await person('fat_loss');
    const tally: Record<string, number> = {};
    for (let i = 0; i < 40; i++) {
      const r = (await http(maya, 'POST', '/weight', { weight_lbs: 180, date: ymd(Date.now()) })).json;
      const [a, b, c] = await Promise.all([
        http(maya, 'PATCH', `/weight/${r.id}`, { date: ymd(Date.now() - DAY) }),
        http(maya, 'PATCH', `/weight/${r.id}`, { weight_lbs: 181 }),
        http(maya, 'DELETE', `/weight/${r.id}`),
      ]);
      for (const x of [a, b]) if (x.status === 200) expect(x.json?.id).toBe(r.id);
      const k = `${a.status}/${b.status}/${c.status}`; tally[k] = (tally[k] ?? 0) + 1;
      expect(await raw(r.id)).toBeUndefined();
    }
    say('I', tally);
  });
});
