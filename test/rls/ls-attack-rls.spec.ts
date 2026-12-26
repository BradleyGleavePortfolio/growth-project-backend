// @ts-nocheck
// LS round 1, attack cases on a live database.
import { randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';
import { TransformationScorecardService } from '../../src/admin/reports/transformation-scorecard.service';
import { ClientAIContextService } from '../../src/ai/client-ai-context.service';
import { ClientContextService } from '../../src/ai/context/client-context.service';
import { CoachBriefService } from '../../src/coach/brief/coach-brief.service';
import { CoachService } from '../../src/coach/coach.service';
import { ConsentService } from '../../src/consent/consent.service';
import { DataExportService } from '../../src/data-export/data-export.service';
import { DigestService } from '../../src/notifications/digest.service';
import { PrismaService } from '../../src/prisma.service';
import { RomanClientContextService } from '../../src/roman/context/roman-client-context.service';
import { RomanConsultationIntakeSource } from '../../src/roman/context/roman-consultation.source';
import { RomanTimelineReader } from '../../src/roman/memory/roman-timeline.reader';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { TimelineService } from '../../src/timeline/timeline.service';
import { AccountService } from '../../src/users/account.service';
import { WeightService } from '../../src/weight/weight.service';
import { WEIGH_INS_NEWEST_FIRST } from '../../src/weight/weight-order';
import { asConfig, makeMockConfig } from '../_fixtures/coach-brief-mocks';
import { fakeOf, grantAllEgress } from '../ai-egress/ai-egress.fakes';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') throw new Error('no database');
const DAY_MS = 86_400_000;
const say = (s: string) => process.stderr.write(`LSATT ${s}\n`);

describe('LS attack', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const audit = fakeOf({ write: jest.fn(async () => undefined) });
  const none = fakeOf({});
  const scope = new SubCoachScopeService(prisma);
  const consent = new ConsentService(prisma, audit);
  const aiContext = new ClientAIContextService(prisma);
  const weight = new WeightService(prisma, fakeOf({ emit: jest.fn() }), aiContext);
  const coach = new CoachService(prisma, audit, consent, scope);
  const brief = new CoachBriefService(prisma, asConfig(makeMockConfig()), grantAllEgress(), undefined, consent);
  const scorecard = new TransformationScorecardService(prisma, fakeOf({ isConfigured: () => false }));
  const digest = new DigestService(prisma, none, asConfig(makeMockConfig()), consent);
  const roman = new RomanClientContextService(prisma, new RomanConsultationIntakeSource(prisma), grantAllEgress());
  const timeline = new TimelineService(prisma);

  const [kim, lee, maya, ana] = Array.from({ length: 4 }, () => randomUUID());
  const supa = Object.fromEntries([kim, lee, maya, ana].map((id) => [id, randomUUID()]));
  const day = (back: number) => new Date(Date.now() - back * DAY_MS).toISOString().slice(0, 10);
  const at = (back: number, h: number) => new Date(new Date(day(back)).getTime() + h * 3_600_000);
  const put = (user_id: string, back: number, weight_lbs: number, logged_at: Date, id = randomUUID()) =>
    prisma.weightLog.create({ data: { id, user_id, date: new Date(day(back)), weight_lbs, logged_at } });
  const lbs = (rows: any[]) => rows.map((r) => r.weight_lbs);
  const page = async (weightsCursor?: string) =>
    (await coach.getClientTimeline(kim, maya, 90, 'coach', { weightsCursor })).weights;
  const walk = async () => {
    const got: any[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 40; i++) {
      const p = await page(cursor);
      got.push(...p);
      if (p.length < 100) return got;
      cursor = p[p.length - 1].id;
    }
    throw new Error('no end');
  };
  const truth = async (who = maya) =>
    (await prisma.weightLog.findMany({ where: { user_id: who } })).sort(
      (a, b) =>
        b.date.getTime() - a.date.getTime() ||
        b.logged_at.getTime() - a.logged_at.getTime() ||
        (a.id < b.id ? 1 : -1),
    );

  beforeAll(async () => {
    for (const id of [kim, lee, maya, ana]) {
      const isCoach = id === kim || id === lee;
      await prisma.user.create({
        data: {
          id, supabase_id: supa[id], email: `${id}@example.test`, name: 'Live person',
          role: isCoach ? 'coach' : 'student',
          coach_id: isCoach ? null : id === maya ? kim : lee,
          ...(isCoach ? {} : { profile: { create: { goal_type: 'fat_loss' } } }),
        },
      });
    }
  });
  afterEach(async () => {
    await prisma.weightLog.deleteMany({ where: { user_id: { in: [maya, ana] } } });
  });
  afterAll(() => prisma.$disconnect());

  /** Every reader, each as the plain list of numbers it tells, oldest first. */
  const everybody = async () => {
    const window = { from: new Date(Date.now() - 12 * DAY_MS), to: new Date(), kinds: ['weight'] };
    const summary = await coach.getClientSummary(kim, maya, undefined, 'coach');
    const tl = await coach.getClientTimeline(kim, maya, 90, 'coach', {});
    const { buffer } = await new DataExportService(prisma)['_buildArchive'](maya, randomUUID());
    const mine = await timeline.getTimeline(maya, { sinceDays: 30, lanes: ['body'], limit: 50 });
    const all = {
      history: lbs((await weight.getHistory(maya, 30)).logs),
      assistant: lbs((await aiContext.buildFresh(maya)).weight_trend_14d),
      coachAssistant: lbs((await new ClientContextService(prisma).build(maya)).weight_trend_90d),
      romanTrend: lbs((await roman.build({ id: maya, role: 'student' })).context.weight_trend.points),
      romanHistory: (await new RomanTimelineReader(prisma, grantAllEgress()).read(maya, window)).events.map((e) => Number(e.facts.weight_lbs)),
      account: lbs((await new AccountService(prisma, audit)['assembleExport'](maya)).weight_logs),
      exported: lbs(JSON.parse(buffer.toString('utf8')).weight_logs),
      coachList: lbs(tl.weights).reverse(),
      coachFeed: tl.events.filter((e) => e.type === 'weight').map((e) => e.ref.weight_lbs).reverse(),
      coachPage: lbs(summary.weight_logs).reverse(),
      timeline: mine.events.map((e) => e.metadata.weightLbs).reverse(),
    };
    const [card] = (await scorecard.build({ userId: maya })).data;
    const daily = await digest['_buildClientDigestData'](maya, 'daily');
    return { all, first: card.starting_weight_lbs, last: card.current_weight_lbs, daily: JSON.stringify(daily.weightMetrics) };
  };

  it('random weeks: ties to the millisecond, moved, corrected and removed ones; everybody says the same', async () => {
    let seed = 7;
    const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
    for (let round = 0; round < 8; round++) {
      const ids: string[] = [];
      for (let n = 0; n < 14; n++) {
        const back = 1 + rnd(5);
        const row = await put(maya, back, Math.round((150 + round + n / 10) * 10) / 10, at(rnd(back + 1), 6 + rnd(3)));
        ids.push(row.id);
      }
      for (let m = 0; m < 4; m++) await weight.updateWeight(maya, ids[rnd(14)], { date: day(1 + rnd(5)) });
      await weight.updateWeight(maya, ids[rnd(14)], { weight_lbs: 170 + round });
      await weight.deleteWeight(maya, ids[rnd(14)]);
      const want = lbs(await truth()).reverse();
      const got = await everybody();
      for (const [name, list] of Object.entries(got.all)) expect({ name, list }).toEqual({ name, list: want });
      expect([got.first, got.last]).toEqual([want[0], want[want.length - 1]]);
      expect(got.daily).toContain(String(want[want.length - 1]));
      await prisma.weightLog.deleteMany({ where: { user_id: maya } });
    }
    say('random weeks: 8 rounds, 11 lists and 3 last weights the same');
  });

  it('the page ends between weigh-ins of one day saved in the same millisecond', async () => {
    const rows = [];
    for (let k = 0; k < 98; k++) rows.push([1 + Math.floor(k / 7), at(1 + Math.floor(k / 7), k % 5)]);
    for (let k = 0; k < 6; k++) rows.push([20, at(20, 8)]);
    for (let k = 0; k < 110; k++) rows.push([30, at(30, 8 + (k % 2))]);
    rows.push([40, at(40, 8)]);
    await prisma.weightLog.createMany({
      data: rows.map(([b, logged_at], k) => ({ user_id: maya, date: new Date(day(b)), weight_lbs: 100 + k, logged_at })),
    });
    const got = await walk();
    expect(got).toHaveLength(215);
    expect(new Set(got.map((r) => r.id)).size).toBe(215);
    expect(got.map((r) => r.id)).toEqual((await truth()).map((r) => r.id));
  });

  it('2,000 weigh-ins of one client in 80 days: every page, none skipped, none twice', async () => {
    await prisma.weightLog.createMany({
      data: Array.from({ length: 2000 }, (_, k) => ({
        user_id: maya, date: new Date(day(1 + (k * 7) % 80)), weight_lbs: 150, logged_at: at(1 + (k * 7) % 80, k % 3),
      })),
    });
    const got = await walk();
    expect(got.map((r) => r.id)).toEqual((await truth()).map((r) => r.id));
  });

  const between = async (act: (first: any[], all: any[]) => Promise<void>) => {
    await prisma.weightLog.deleteMany({ where: { user_id: maya } });
    await prisma.weightLog.createMany({
      data: Array.from({ length: 130 }, (_, k) => ({
        user_id: maya, date: new Date(day(2 + Math.floor(k / 3))), weight_lbs: 150, logged_at: at(2 + Math.floor(k / 3), 5 + (k % 3)),
      })),
    });
    const all = await truth();
    const first = await page();
    await act(first, all);
    const second = await page(first[99].id);
    const shown = [...first, ...second].map((r) => r.id);
    const kept = new Set(all.map((r) => r.id));
    return {
      second: second.length,
      twice: shown.length - new Set(shown).size,
      missing: all.filter((r) => !shown.includes(r.id)).length,
      strangers: shown.filter((id) => !kept.has(id)).length,
    };
  };
  it('between two pages: one added, moved or removed', async () => {
    const out: Record<string, unknown> = {
      nothing: await between(async () => undefined),
      addedToday: await between(async () => void (await put(maya, 0, 151, new Date()))),
      addedOnTheDayOfTheCut: await between(async (f) => void (await prisma.weightLog.create({ data: { user_id: maya, date: f[99].date, weight_lbs: 151 } }))),
      removedFromPage2: await between(async (_f, all) => weight.deleteWeight(maya, all[110].id)),
      removedFromPage1: await between(async (f) => weight.deleteWeight(maya, f[3].id)),
      movedFromPage1ToPage2: await between(async (f) => void (await weight.updateWeight(maya, f[3].id, { date: day(43) }))),
      movedFromPage2ToToday: await between(async (_f, all) => void (await weight.updateWeight(maya, all[110].id, { date: day(0) }))),
      theCursorItselfMovedOlder: await between(async (f) => void (await weight.updateWeight(maya, f[99].id, { date: day(41) }))),
      theCursorItselfRemoved: await between(async (f) => weight.deleteWeight(maya, f[99].id)),
    };
    for (const [k, v] of Object.entries(out)) say(`between ${k}: ${JSON.stringify(v)}`);
    expect(out.nothing).toEqual({ second: 30, twice: 0, missing: 0, strangers: 0 });
    expect(out.addedToday).toEqual({ second: 30, twice: 0, missing: 0, strangers: 0 });
    expect(out.addedOnTheDayOfTheCut).toEqual({ second: 30, twice: 0, missing: 0, strangers: 0 });
  });

  it('a corrected or moved one: which is the newest of its new day', async () => {
    const mon = await put(maya, 3, 200, at(3, 8));
    const tue = await put(maya, 2, 190, at(2, 8));
    await weight.updateWeight(maya, tue.id, { date: day(3) });
    let e = await everybody();
    say(`moved back onto a day that has one: last ${e.last}, history ${e.all.history}`);
    expect(e.last).toBe(190);
    await weight.updateWeight(maya, tue.id, { date: day(2) });
    await weight.updateWeight(maya, mon.id, { date: day(2) });
    e = await everybody();
    say(`moved forward onto a day that has one: last ${e.last}, history ${e.all.history}`);
    expect(e.last).toBe(190);
    await weight.updateWeight(maya, mon.id, { weight_lbs: 189 });
    e = await everybody();
    say(`the earlier one corrected: last ${e.last}, history ${e.all.history}`);
    expect(e.last).toBe(190);
    expect(new Set(Object.values(e.all).map((l) => l.join())).size).toBe(1);
  });

  it('a weight from Apple Health beside a typed one changes no list', async () => {
    await put(maya, 1, 180, at(1, 8));
    const before = await everybody();
    const c = await prisma.wearableConnection.create({ data: { user_id: maya, provider: 'APPLE_HEALTHKIT' } });
    await prisma.wearableSample.create({
      data: {
        user_id: maya, connection_id: c.id, provider: 'APPLE_HEALTHKIT', metric: 'BODY_WEIGHT_KG', bucket: 'HEALTH_FITNESS',
        value: 99, unit: 'kg', start_at: at(1, 20), end_at: at(1, 20), dedup_key: randomUUID(),
      },
    });
    expect(await everybody()).toEqual(before);
    await prisma.wearableConnection.delete({ where: { id: c.id } });
  });

  it('the answer the phone gets keeps its shape: every column, every row', async () => {
    await put(maya, 1, 180, at(1, 8));
    await put(maya, 1, 181, at(1, 9));
    const cols = ['client_uuid', 'date', 'id', 'logged_at', 'notes', 'user_id', 'weight_lbs'];
    const h = await weight.getHistory(maya, 30);
    expect(Object.keys(h)).toEqual(['logs', 'height_cm']);
    const s = await coach.getClientSummary(kim, maya, undefined, 'coach');
    for (const list of [h.logs, await page(), s.weight_logs]) {
      expect(list).toHaveLength(2);
      for (const r of list) expect(Object.keys(r).sort()).toEqual(cols);
    }
  });

  it('row security with the real role: the order shows nobody more', async () => {
    await put(maya, 1, 180, at(1, 8));
    await put(maya, 1, 181, at(1, 9));
    await put(ana, 1, 140, at(1, 8));
    const as = (who: string) =>
      prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
        await tx.$executeRawUnsafe(`SELECT set_config('request.jwt.claims', $1, true)`, JSON.stringify({ sub: supa[who], role: 'authenticated' }));
        await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_id', $1, true)`, who);
        await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_role', $1, true)`, who === kim || who === lee ? 'coach' : 'student');
        return lbs(await tx.weightLog.findMany({ where: { user_id: { in: [maya, ana] } }, orderBy: WEIGH_INS_NEWEST_FIRST }));
      });
    const seen = { maya: await as(maya), ana: await as(ana), kim: await as(kim), lee: await as(lee) };
    say(`row security: ${JSON.stringify(seen)}`);
    expect(seen).toEqual({ maya: [181, 180], ana: [140], kim: [181, 180], lee: [140] });
    // Through the service: a coach who is not hers.
    await expect(coach.getClientTimeline(lee, maya, 90, 'coach', {})).rejects.toThrow();
  });

  it('the plans with 2,000 weigh-ins for each of 45 clients', async () => {
    jest.setTimeout(180000);
    const ids = Array.from({ length: 45 }, () => randomUUID());
    await prisma.user.createMany({
      data: ids.map((id) => ({ id, supabase_id: id, email: `${id}@example.test`, name: 'Live person', role: 'student', coach_id: kim })),
    });
    await prisma.$executeRawUnsafe(
      `INSERT INTO "WeightLog" ("id","user_id","date","weight_lbs","logged_at")
       SELECT gen_random_uuid()::text, u, (current_date - (g/2)), 150 + g%7, (current_date - (g/2)) + (g%2) * interval '9 hours'
         FROM unnest($1::text[]) u, generate_series(0,1999) g ORDER BY random()`, ids);
    // One client with 2,000 on one single day: the worst a tie can be.
    await prisma.$executeRawUnsafe(
      `INSERT INTO "WeightLog" ("id","user_id","date","weight_lbs","logged_at")
       SELECT gen_random_uuid()::text, $1, current_date - 1, 150, now() - g * interval '1 second' FROM generate_series(1,2000) g`, ana);
    await prisma.$executeRawUnsafe('ANALYZE "WeightLog"');
    const spy = new PrismaClient({ datasources: { db: { url: DB_URL } }, log: [{ emit: 'event', level: 'query' }] });
    const heard: { query: string; params: string }[] = [];
    spy.$on('query', (e) => heard.push({ query: e.query, params: e.params }));
    const day90 = new Date(day(90));
    const lit = (v: unknown) => (typeof v === 'number' ? String(v) : `'${String(v).replace(/'/g, "''")}'`);
    const plan = async (sql: string) => {
      const best: { ms: number; text: string[] }[] = [];
      for (let i = 0; i < 5; i++) {
        const rows = await prisma.$queryRawUnsafe(`EXPLAIN (ANALYZE, BUFFERS) ${sql}`);
        const text = rows.map((r) => r['QUERY PLAN']);
        best.push({ ms: Number(/([\d.]+) ms/.exec(text[text.length - 1])[1]), text });
      }
      return best.sort((a, b) => a.ms - b.ms)[0];
    };
    const u = ids[7];
    const OLD = { d: { date: 'desc' }, a: { date: 'asc' } };
    const NEW_D = WEIGH_INS_NEWEST_FIRST;
    const NEW_A = [{ date: 'asc' }, { logged_at: 'asc' }, { id: 'asc' }];
    const cur = (await spy.weightLog.findMany({ where: { user_id: u, date: { gte: day90 } }, orderBy: NEW_D, take: 100 }))[99].id;
    const oneDay = (await spy.weightLog.findMany({ where: { user_id: ana }, orderBy: NEW_D, take: 100 }))[99].id;
    const asks: Record<string, (o: any) => Promise<unknown>> = {
      'history all': (o) => spy.weightLog.findMany({ where: { user_id: u, date: { gte: new Date(day(3650)) } }, orderBy: o.asc }),
      'history 30 days': (o) => spy.weightLog.findMany({ where: { user_id: u, date: { gte: new Date(day(30)) } }, orderBy: o.asc }),
      'coach list page 1': (o) => spy.weightLog.findMany({ where: { user_id: u, date: { gte: day90 } }, orderBy: o.desc, take: 100 }),
      'coach list page 2': (o) => spy.weightLog.findMany({ where: { user_id: u, date: { gte: day90 } }, orderBy: o.desc, take: 100, cursor: { id: cur }, skip: 1 }),
      'coach list page 2, 2000 on one day': (o) => spy.weightLog.findMany({ where: { user_id: ana, date: { gte: day90 } }, orderBy: o.desc, take: 100, cursor: { id: oneDay }, skip: 1 }),
      'last weight': (o) => spy.weightLog.findFirst({ where: { user_id: u }, orderBy: o.desc, select: { weight_lbs: true } }),
      'trend 45 clients': (o) => spy.weightLog.findMany({ where: { user_id: { in: ids }, date: { gte: new Date(day(30)) } }, orderBy: [{ user_id: 'asc' }, ...[].concat(o.desc)], select: { user_id: true, date: true, weight_lbs: true } }),
    };
    for (const [name, ask] of Object.entries(asks)) {
      const ms: string[] = [];
      let text: string[] = [];
      let sql = '';
      for (const o of [{ asc: OLD.a, desc: OLD.d }, { asc: NEW_A, desc: NEW_D }]) {
        heard.length = 0;
        const t = process.hrtime.bigint();
        const rows = await ask(o);
        const wall = Number(process.hrtime.bigint() - t) / 1e6;
        await new Promise((r) => setTimeout(r, 30));
        const q = heard.filter((h) => /WeightLog/.test(h.query)).pop();
        const params = [...q.params.slice(1, -1).matchAll(/"((?:[^"\\]|\\.)*)"|([^,]+)/g)].map((m) => m[1] ?? m[2]);
        sql = q.query.replace(/\$(\d+)/g, (_m, n) => lit(params[Number(n) - 1]));
        const p = await plan(sql);
        text = p.text;
        ms.push(`${p.ms} ms (${Array.isArray(rows) ? rows.length : 1} rows, wall ${wall.toFixed(1)} ms)`);
      }
      say(`plan ${name}: day alone ${ms[0]} -> day, time, id ${ms[1]}`);
      if (name !== 'trend 45 clients') say(`  sql ${sql.slice(0, 900)}`);
      for (const line of text) say(`  | ${line.slice(0, 200)}`);
    }
    const briefSql = (order: string, extra: string) => `WITH ranked AS (SELECT "user_id","weight_lbs","logged_at", ROW_NUMBER() OVER (PARTITION BY "user_id" ORDER BY ${order}) AS rn
      FROM "WeightLog" WHERE "user_id" = ANY(ARRAY[${ids.map(lit).join(',')}]::text[]) ${extra})
      SELECT r1."user_id", (r1."weight_lbs" - r2."weight_lbs")::float FROM ranked r1 JOIN ranked r2 ON r2."user_id" = r1."user_id" AND r2.rn = 2
      WHERE r1.rn = 1 AND ABS(r1."weight_lbs" - r2."weight_lbs") >= 4.4 ORDER BY r1."logged_at" DESC LIMIT 100`;
    const a = await plan(briefSql('"logged_at" DESC', ''));
    const b = await plan(briefSql('"date" DESC, "logged_at" DESC, "id" DESC', `AND "date" <= (now() AT TIME ZONE 'UTC' + interval '14 hours')::date`));
    say(`plan brief, 45 clients with 2,000 each: time logged ${a.ms} ms -> day, time, id ${b.ms} ms`);
    for (const line of b.text) say(`  | ${line.slice(0, 200)}`);
    await spy.$disconnect();
    await prisma.weightLog.deleteMany({ where: { user_id: { in: ids } } });
  });

  const walkMine = async () => {
    const got: any[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 12; i++) {
      const p = await timeline.getTimeline(maya, { sinceDays: 365, lanes: ['body', 'win', 'friction'], limit: 20, cursor });
      got.push(...p.events.map((e) => e.metadata.weightLbs));
      if (!p.nextCursor) return got;
      cursor = p.nextCursor;
    }
    return got;
  };
  it('OLDER THAN THIS CHANGE: the timeline of the client, one weigh-in a day for 45 days, pages of 20 as the phone asks', async () => {
    for (let b = 1; b <= 45; b++) await put(maya, b, 100 + b, at(b, 8));
    const got = await walkMine();
    say(`me/timeline 45 days: shown ${got.length}, distinct ${new Set(got).size}, missing ${Array.from({ length: 45 }, (_, k) => 101 + k).filter((n) => !got.includes(n))}`);
    expect(new Set(got).size).toBe(45);
  });
  it('OLDER THAN THIS CHANGE: the timeline of the client, three a day, the page ends inside a day', async () => {
    for (let k = 0; k < 45; k++) await put(maya, 1 + Math.floor(k / 3), 100 + k, at(1 + Math.floor(k / 3), 8 + (k % 3)));
    const got = await walkMine();
    say(`me/timeline three a day: stored 45, shown ${got.length}, distinct ${new Set(got).size}`);
    expect([got.length, new Set(got).size]).toEqual([45, 45]);
  });
});
