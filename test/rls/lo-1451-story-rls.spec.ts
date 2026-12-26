/** Seat LO round 1 on #1451: one client's morning, read by every reader on a live database. Never merged. */
import { randomUUID } from 'crypto';
import { NotFoundException, ValidationPipe } from '@nestjs/common';
import type { FinanceAdminClient } from '../../src/admin/federation/finance-admin.client';
import { TransformationScorecardService } from '../../src/admin/reports/transformation-scorecard.service';
import { ClientAIContextService } from '../../src/ai/client-ai-context.service';
import { ClientContextService } from '../../src/ai/context/client-context.service';
import type { AuditService } from '../../src/audit/audit.service';
import { CoachBriefService } from '../../src/coach/brief/coach-brief.service';
import { CoachService } from '../../src/coach/coach.service';
import { ConsentService } from '../../src/consent/consent.service';
import { DataExportService } from '../../src/data-export/data-export.service';
import { DigestService } from '../../src/notifications/digest.service';
import { PrismaService } from '../../src/prisma.service';
import { PtmHeuristicService } from '../../src/ptm/ptm-heuristic.service';
import type { PtmService } from '../../src/ptm/ptm.service';
import { RomanClientContextService } from '../../src/roman/context/roman-client-context.service';
import { RomanConsultationIntakeSource } from '../../src/roman/context/roman-consultation.source';
import { RomanTimelineReader } from '../../src/roman/memory/roman-timeline.reader';
import { RomanReadToolbox } from '../../src/roman/tools/roman-read-tools';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { TimelineService } from '../../src/timeline/timeline.service';
import { AccountService } from '../../src/users/account.service';
import { UpdateWeightDto } from '../../src/weight/weight.dto';
import { newestOfEachDay } from '../../src/weight/weight-order';
import { WeightService } from '../../src/weight/weight.service';
import { asConfig, makeMockConfig } from '../_fixtures/coach-brief-mocks';
import { fakeOf, grantAllEgress } from '../ai-egress/ai-egress.fakes';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl({ required: true });
const DAY_MS = 86_400_000;
const say = (...x: unknown[]) => process.stdout.write(`LO1451 ${x.map((v) => JSON.stringify(v)).join(' ')}\n`);

describe('LO round 1 on 1451: the story, live', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const audit = fakeOf<AuditService>({ write: jest.fn(async () => undefined) });
  const none = fakeOf<never>({});
  const emit = jest.fn();
  const consent = new ConsentService(prisma, audit);
  const aiContext = new ClientAIContextService(prisma);
  const weight = new WeightService(prisma, fakeOf<PtmService>({ emit }), aiContext);
  const coach = new CoachService(prisma, audit, consent, new SubCoachScopeService(prisma));
  const brief = new CoachBriefService(prisma, asConfig(makeMockConfig()), grantAllEgress(), undefined, consent);
  const scorecard = new TransformationScorecardService(prisma, fakeOf<FinanceAdminClient>({ isConfigured: () => false }));
  const digest = new DigestService(prisma, none, asConfig(makeMockConfig()), consent);
  const ptm = new PtmHeuristicService(prisma);
  const tools = new RomanReadToolbox(prisma, new RomanTimelineReader(prisma, grantAllEgress()));
  const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
  const patch = async (who: string, id: string, body: object) =>
    weight.updateWeight(who, id, await pipe.transform(body, { type: 'body', metatype: UpdateWeightDto }));

  const kim = randomUUID();
  const day = (back: number) => new Date(Date.now() - back * DAY_MS).toISOString().slice(0, 10);
  const at = (back: number, h: number, m = 0) => new Date(new Date(day(back)).getTime() + h * 3_600_000 + m * 60_000);
  const lbs = (rows: readonly { weight_lbs: number }[]) => rows.map((r) => r.weight_lbs);
  const person = async (id = randomUUID(), goal_type: 'fat_loss' | 'maintenance' = 'fat_loss') => {
    await prisma.user.create({
      data: {
        id, supabase_id: id, email: `${id}@example.test`, name: 'Live person',
        role: id === kim ? 'coach' : 'student', coach_id: id === kim ? null : kim,
        ...(id === kim ? {} : { profile: { create: { goal_type } }, notification_prefs: { create: { timezone: 'UTC' } } }),
      },
    });
    return id;
  };
  const put = async (user_id: string, back: number, weight_lbs: number, logged_at: Date, id = randomUUID()) => {
    await prisma.weightLog.create({ data: { id, user_id, date: new Date(day(back)), weight_lbs, logged_at } });
    return id;
  };
  beforeAll(() => person(kim).then(() => undefined));
  afterAll(() => prisma.$disconnect());

  /** What each reader calls the weigh-ins, all oldest first here, so one list stands for all. */
  const everyList = async (who: string): Promise<Record<string, number[]>> => {
    const page = await coach.getClientTimeline(kim, who, 90, 'coach', {});
    const file = await coach.getClientSummary(kim, who, undefined, 'coach');
    const roman = new RomanClientContextService(prisma, new RomanConsultationIntakeSource(prisma), grantAllEgress());
    const history = await tools.run({ id: who, role: 'student' }, 'read_history', { kinds: ['weight'], from: day(20), to: day(0) }, { now: new Date() });
    const tl = await new TimelineService(prisma).getTimeline(who, { sinceDays: 90, lanes: ['body'], limit: 50 });
    const { buffer } = await new DataExportService(prisma)['_buildArchive'](who, randomUUID());
    const told = JSON.stringify(history);
    return {
      'Home 30 days': lbs((await weight.getHistory(who, 30)).logs),
      'Progress 3650 days': lbs((await weight.getHistory(who, 3650)).logs),
      'assistant 14 days': lbs((await aiContext.buildFresh(who)).weight_trend_14d),
      'coach assistant 90 days': lbs((await new ClientContextService(prisma).build(who)).weight_trend_90d),
      'Roman trend': lbs((await roman.build({ id: who, role: 'student' })).context.weight_trend.points),
      'Roman read_history': [...told.matchAll(/weight_lbs\\*":([0-9.]+)/g)].map((m) => Number(m[1])),
      'coach list': lbs(page.weights ?? []).reverse(),
      'coach feed': (page.events ?? []).filter((e) => e.type === 'weight').map((e) => (e.ref as { weight_lbs: number }).weight_lbs).reverse(),
      'coach file': lbs(file.weight_logs ?? []).reverse(),
      'client timeline': tl.events.map((e) => (e.eventType === 'weight_logged' ? e.metadata.weightLbs : NaN)).reverse(),
      'account export': lbs((await new AccountService(prisma, audit)['assembleExport'](who)).weight_logs),
      'data export': lbs(JSON.parse(buffer.toString('utf8')).weight_logs),
    };
  };
  const lastSaid = async (who: string) => {
    const [row] = (await scorecard.build({ userId: who })).data;
    const daily = JSON.stringify((await digest['_buildClientDigestData'](who, 'daily')) as object);
    const { summary } = await brief.generateBrief(kim, 'UTC', day(0), { force: true });
    return {
      scorecard: row.current_weight_lbs,
      start: row.starting_weight_lbs,
      digest: /Last logged weight","value":"([0-9.]+)/.exec(daily)?.[1],
      brief: (summary?.action_items ?? []).filter((i) => i.type === 'weight_flag' && i.client_id === who).map((i) => i.detail),
    };
  };
  const agree = async (who: string, want: number[]) => {
    const lists = await everyList(who);
    say('lists', want, Object.entries(lists).filter(([, l]) => JSON.stringify(l) !== JSON.stringify(want)));
    for (const [name, list] of Object.entries(lists)) expect([name, list]).toEqual([name, want]);
  };

  it('7:00 a slip, 7:01 the right one, noon the first corrected, then one of last week moved to today: one number everywhere, at every look', async () => {
    const maya = await person();
    await weight.logWeight(maya, { weight_lbs: 184, date: day(6) });
    const old = (await weight.getHistory(maya, 30)).logs[0].id;
    await prisma.weightLog.update({ where: { id: old }, data: { logged_at: at(6, 7) } });
    const slip = await weight.logWeight(maya, { weight_lbs: 128.2, date: day(0), client_uuid: randomUUID() });
    const right = await weight.logWeight(maya, { weight_lbs: 182.4, date: day(0), client_uuid: randomUUID() });
    expect(right.logged_at.getTime()).toBeGreaterThanOrEqual(slip.logged_at.getTime());
    // The times of the story: a minute apart, whatever hour the lane runs.
    const now = Date.now();
    await prisma.weightLog.update({ where: { id: right.id }, data: { logged_at: new Date(now - 60_000) } });
    await prisma.weightLog.update({ where: { id: slip.id }, data: { logged_at: new Date(now - 120_000) } });

    await agree(maya, [184, 128.2, 182.4]);
    const a = await lastSaid(maya);
    say('after the slip', a);
    expect(a).toMatchObject({ scorecard: 182.4, start: 184, digest: '182.4', brief: ['Weight change of 54.2 lbs needs review'] });

    const fixed = await patch(maya, slip.id, { weight_lbs: 182.6 });
    expect(fixed.logged_at.getTime()).toBe(now - 120_000);
    await agree(maya, [184, 182.6, 182.4]);
    const b = await lastSaid(maya);
    say('after the correction', b);
    expect(b).toMatchObject({ scorecard: 182.4, digest: '182.4', brief: [] });

    await patch(maya, old, { date: day(0) });
    // Moved: a day only. It keeps the time it was logged, so it is the oldest of its new day, not the newest.
    await agree(maya, [184, 182.6, 182.4]);
    const c = await lastSaid(maya);
    say('after the move', c);
    expect(c).toMatchObject({ scorecard: 182.4, digest: '182.4', start: 184, brief: [] });

    // The same answer at each look, also when the rows lie otherwise on the disk or no index is read.
    for (const how of ['UPDATE "WeightLog" SET "notes" = \'x\' WHERE "weight_lbs" = 182.4', 'UPDATE "WeightLog" SET "notes" = NULL WHERE "weight_lbs" = 184',
      'SET enable_indexscan = off', 'SET enable_bitmapscan = off', 'SET enable_incremental_sort = off']) {
      await prisma.$executeRawUnsafe(how);
      await agree(maya, [184, 182.6, 182.4]);
    }
    await prisma.$executeRawUnsafe('RESET ALL');

    // The right one was on the wrong day: moved to yesterday, "last" goes back to the other of today.
    await patch(maya, right.id, { date: day(1) });
    await agree(maya, [182.4, 184, 182.6]);
    expect(await lastSaid(maya)).toMatchObject({ scorecard: 182.6, digest: '182.6', start: 182.4 });
    // A removed one is gone, and the next one is the last.
    await weight.deleteWeight(maya, slip.id);
    await agree(maya, [182.4, 184]);
    expect(await lastSaid(maya)).toMatchObject({ scorecard: 184, digest: '184' });
    await expect(patch(kim, old, { weight_lbs: 90 })).rejects.toBeInstanceOf(NotFoundException);
  });

  it('what the phone gets keeps its keys and its length', async () => {
    const eve = await person();
    for (let i = 0; i < 7; i++) await put(eve, 1 + (i % 2), 150 + i, at(3, 8 + i));
    const keys = (r: object) => Object.keys(r).sort();
    const row = ['client_uuid', 'date', 'id', 'logged_at', 'notes', 'user_id', 'weight_lbs'];
    const h = await weight.getHistory(eve, 30);
    expect([keys(h), keys(h.logs[0]), h.logs.length]).toEqual([['height_cm', 'logs'], row, 7]);
    const page = await coach.getClientTimeline(kim, eve, 90, 'coach', {});
    expect([keys(page.weights![0]), page.weights!.length]).toEqual([row, 7]);
    const file = await coach.getClientSummary(kim, eve, undefined, 'coach');
    expect([keys(file.weight_logs[0]), file.weight_logs.length]).toEqual([row, 7]);
    const told = JSON.stringify(await tools.run({ id: eve, role: 'student' }, 'read_history', { kinds: ['weight'], from: day(5), to: day(0) }, { now: new Date() }));
    say('Roman is told', told.slice(0, 400));
    expect(told).not.toMatch(/logged_at|WeightLog/);
  });

  it('the coach list walks 260 rows on 6 days, a third in the same moment: each once, whichever row the page ends on', async () => {
    const ana = await person();
    const rows = Array.from({ length: 260 }, (_, k) => k).sort((a, b) => ((a * 97) % 260) - ((b * 97) % 260));
    for (const k of rows) await put(ana, 1 + (k % 6), 150 + k / 10, at(8, k % 3 ? 6 + (k % 11) : 5));
    const seen: string[] = [];
    let cursor: string | undefined;
    const sizes: number[] = [];
    do {
      const w = (await coach.getClientTimeline(kim, ana, 90, 'coach', { weightsCursor: cursor })).weights!;
      sizes.push(w.length);
      seen.push(...w.map((r) => r.id));
      cursor = w.length === 100 ? w[99].id : undefined;
    } while (cursor);
    say('coach list pages', sizes);
    expect(sizes).toEqual([100, 100, 60]);
    expect(new Set(seen).size).toBe(260);
    const inSql = await prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM "WeightLog" WHERE user_id = $1 ORDER BY date DESC, logged_at DESC, id DESC`, ana);
    expect(seen).toEqual(inSql.map((r) => r.id));
  });

  it("Roman's history in pages of 3, eight on one day, two in the same moment: each once and in order", async () => {
    const ben = await person();
    const want: number[] = [];
    for (const [i, h] of [4, 1, 7, 2, 6, 3, 5, 5].entries()) await put(ben, 2, 160 + h + i / 10, at(2, h), `${i === 7 ? 'a' : 'f'}${randomUUID().slice(1)}`);
    want.push(161.1, 162.3, 163.5, 164, 165.7, 165.6, 166.4, 167.2);
    const reader = new RomanTimelineReader(prisma, grantAllEgress());
    const got: number[] = [];
    const ids: string[] = [];
    let cursor: string | undefined;
    for (let n = 0; n < 9; n++) {
      const p = await reader.read(ben, { from: at(6, 0), to: new Date(), kinds: ['weight'], limit: 3, cursor });
      got.push(...p.events.map((e) => Number(e.facts.weight_lbs)));
      ids.push(...p.events.map((e) => e.source.id));
      if (!p.next_cursor) break;
      cursor = p.next_cursor;
    }
    expect(got).toEqual(want.map((n) => Math.round(n * 10) / 10));
    expect(new Set(ids).size).toBe(8);
  });

  it('two clients side by side: the newest of a day is never taken away because the client before it weighed in on that day', async () => {
    // Ids in a known order: the first one's only day is the newest day of the second.
    const base = randomUUID().slice(4);
    const one = await person(`0000${base}`);
    const two = await person(`0001${base}`);
    await put(one, 1, 170, at(1, 8));
    for (const [back, w] of [[3, 180], [2, 181], [1, 182]]) await put(two, back, w, at(back, 8));
    const flagged = (await coach.getAlerts(kim, 'coach')).filter((a) => a.type === 'weight_increasing').map((a) => a.client_id);
    expect(flagged).toContain(two);
    expect(flagged).not.toContain(one);
    const d = (n: number) => new Date(day(n));
    expect(newestOfEachDay([{ user_id: 'a', date: d(1) }, { user_id: 'b', date: d(1) }, { user_id: 'b', date: d(1) }, { user_id: 'b', date: d(2) }])).toHaveLength(3);
    expect(newestOfEachDay([])).toEqual([]);
  });

  it('the trend behind the coach list follows the same order: the moved one is the oldest of its day', async () => {
    const mia = await person();
    await put(mia, 3, 190, at(3, 8));
    await put(mia, 0, 186, at(0, 0, 1));
    const old = await put(mia, 5, 188, at(5, 8));
    const factor = async () => (await ptm.score(mia)).factors.find((f) => f.key === 'weight_trend_aligned')?.observed;
    const before = await factor();
    await patch(mia, old, { date: day(0) });
    const after = await factor();
    say('trend', before, after);
    expect(before).toBeCloseTo((0 + 2 - 4) / 3, 5); // 188, 190, 186
    expect(after).toBeCloseTo((0 - 2 - 2) / 3, 5); // 190, 188, 186
  });

  it('MEASURE, no verdict: the client timeline in pages of 20, as the phone reads them', async () => {
    const zoe = await person();
    for (let i = 0; i < 50; i++) await put(zoe, i, 200 - i / 10, at(i, 0, 1));
    const service = new TimelineService(prisma);
    const walk = async (who: string, limit: number) => {
      const ids: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const p = await service.getTimeline(who, { sinceDays: 365, lanes: ['body', 'win', 'friction'], limit, cursor });
        ids.push(...p.events.map((e) => e.id));
        cursor = p.nextCursor ?? undefined;
        pages++;
      } while (cursor && pages < 20);
      return { pages, sent: ids.length, different: new Set(ids).size };
    };
    say('timeline, 50 daily weigh-ins, pages of 20', await walk(zoe, 20));
    const lea = await person();
    for (let i = 0; i < 9; i++) await put(lea, 1 + Math.floor(i / 3), 140 + i, at(5, i));
    say('timeline, 9 weigh-ins on 3 days, pages of 4', await walk(lea, 4));
  });
});
