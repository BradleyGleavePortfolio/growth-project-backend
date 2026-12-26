import './zb-set-brief-id';
/**
 * WEIGHT-DAY-ORDER-BE: a weigh-in has a day and no hour, so several of one day tie on `date`. On a real
 * database every reader puts them in one order: by day, then by the time each was logged, then by id.
 *
 * The rows are stored in an order that is neither that one nor its reverse, and two of them are moved to
 * their day with the real PATCH, so a reader that sorts by day alone answers in another order.
 * The real services run on the superuser connection, as the API does; who may read a weigh-in does not
 * change here (test/rls/food-body-rls.spec.ts, test/rls/weigh-in-fix-rls.spec.ts hold that).
 * Runs in rls-live-tests. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { randomUUID } from 'crypto';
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
import type { PtmService } from '../../src/ptm/ptm.service';
import { RomanClientContextService } from '../../src/roman/context/roman-client-context.service';
import { RomanConsultationIntakeSource } from '../../src/roman/context/roman-consultation.source';
import { RomanTimelineReader } from '../../src/roman/memory/roman-timeline.reader';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { TimelineService } from '../../src/timeline/timeline.service';
import { AccountService } from '../../src/users/account.service';
import { WeightService } from '../../src/weight/weight.service';
import { asConfig, makeMockConfig } from '../_fixtures/coach-brief-mocks';
import { fakeOf, grantAllEgress } from '../ai-egress/ai-egress.fakes';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('weight-day-order-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

const DAY_MS = 86_400_000;

(DB_URL ? describe : describe.skip)('WEIGHT-DAY-ORDER-BE: several weigh-ins on one day', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const audit = fakeOf<AuditService>({ write: jest.fn(async () => undefined) });
  const emit = jest.fn();
  const none = fakeOf<never>({});
  const scope = new SubCoachScopeService(prisma);
  const consent = new ConsentService(prisma, audit);
  const aiContext = new ClientAIContextService(prisma);
  const weight = new WeightService(prisma, fakeOf<PtmService>({ emit }), aiContext);
  const coach = new CoachService(prisma, audit, consent, scope);
  const brief = new CoachBriefService(
    prisma,
    asConfig(makeMockConfig()),
    grantAllEgress(),
    undefined,
    consent,
  );
  const scorecard = new TransformationScorecardService(
    prisma,
    fakeOf<FinanceAdminClient>({ isConfigured: () => false }),
  );
  const digest = new DigestService(prisma, none, asConfig(makeMockConfig()), consent);
  const roman = new RomanClientContextService(
    prisma,
    new RomanConsultationIntakeSource(prisma),
    grantAllEgress(),
  );

  // Fictional people, fresh ids per run. Coach Kim; Maya, Ana and Ben are Kim's clients.
  const [kim, maya, ana, ben] = Array.from({ length: 4 }, () => randomUUID());

  /** The day n days ago (UTC), as the phone sends it, and an hour of that day. */
  const day = (back: number) => new Date(Date.now() - back * DAY_MS).toISOString().slice(0, 10);
  const at = (back: number, hour: number) =>
    new Date(new Date(day(back)).getTime() + hour * 3_600_000);

  /** Stores one weigh-in; its id ends with `n`, so ids of one call sort as their numbers do. */
  type Row = [n: number, onDay: number, lbs: number, loggedAt: Date];
  const store = async (user_id: string, rows: Row[]) => {
    const prefix = randomUUID();
    for (const [n, back, weight_lbs, logged_at] of rows) {
      const id = `${prefix}-${n}`;
      await prisma.weightLog.create({
        data: { id, user_id, date: new Date(day(back)), weight_lbs, logged_at },
      });
    }
    return (n: number) => `${prefix}-${n}`;
  };

  /** Three saved in the same moment, five days ago; five on one day three days ago, two of them moved there. */
  const storeWeek = async (user_id: string) => {
    const id = await store(user_id, [
      [2, 5, 190.2, at(5, 8)],
      [3, 5, 190.3, at(5, 8)],
      [1, 5, 190.1, at(5, 8)],
      [6, 3, 188.2, at(3, 12)],
      [4, 3, 188.3, at(3, 19)],
      [7, 3, 188.1, at(3, 7)],
      [8, 4, 188.0, at(4, 8)],
      [5, 2, 188.4, at(2, 9)],
    ]);
    await weight.updateWeight(user_id, id(5), { date: day(3) });
    await weight.updateWeight(user_id, id(8), { date: day(3) });
  };
  /** By day, then by the time it was logged, then by id: the numbers rise and fall as the rows should. */
  const OLDEST_FIRST = [190.1, 190.2, 190.3, 188.0, 188.1, 188.2, 188.3, 188.4];
  const NEWEST_FIRST = [...OLDEST_FIRST].reverse();
  const lbs = (rows: readonly { weight_lbs: number }[]) => rows.map((r) => r.weight_lbs);

  const coachPage = async (weightsCursor?: string) => {
    const page = await coach.getClientTimeline(kim, maya, 90, 'coach', { weightsCursor });
    if (!page.weights || !page.events) throw new Error('Kim does not read Maya');
    return { weights: page.weights, events: page.events };
  };

  beforeAll(async () => {
    for (const id of [kim, maya, ana, ben]) {
      await prisma.user.create({
        data: {
          id,
          supabase_id: id,
          email: `${id}@example.test`,
          name: 'Live person',
          role: id === kim ? 'coach' : 'student',
          coach_id: id === kim ? null : kim,
          ...(id === kim ? {} : { profile: { create: { goal_type: 'fat_loss' } } }),
        },
      });
    }
  });
  afterEach(async () => {
    await prisma.weightLog.deleteMany({ where: { user_id: { in: [maya, ana, ben] } } });
    emit.mockClear();
  });
  afterAll(() => prisma.$disconnect());

  const oldestFirst: [string, () => Promise<number[]>][] = [
    ["the client's history", async () => lbs((await weight.getHistory(maya, 30)).logs)],
    [
      "the assistant's 14 days",
      async () => lbs((await aiContext.buildFresh(maya)).weight_trend_14d),
    ],
    [
      "the coach assistant's 90 days",
      async () => lbs((await new ClientContextService(prisma).build(maya)).weight_trend_90d),
    ],
    [
      "Roman's trend",
      async () =>
        lbs((await roman.build({ id: maya, role: 'student' })).context.weight_trend.points),
    ],
    [
      "Roman's history",
      async () => {
        const window = { from: new Date(Date.now() - 10 * DAY_MS), to: new Date() };
        const reader = new RomanTimelineReader(prisma, grantAllEgress());
        const { events } = await reader.read(maya, { ...window, kinds: ['weight'] });
        return events.map((e) => Number(e.facts.weight_lbs));
      },
    ],
    [
      'the export of the account',
      async () =>
        lbs((await new AccountService(prisma, audit)['assembleExport'](maya)).weight_logs),
    ],
    [
      'the export of all data',
      async () => {
        const { buffer } = await new DataExportService(prisma)['_buildArchive'](maya, randomUUID());
        return lbs(JSON.parse(buffer.toString('utf8')).weight_logs);
      },
    ],
  ];
  it.each(oldestFirst)('%s: oldest first, the newest of the last day last', async (_name, read) => {
    await storeWeek(maya);
    expect(await read()).toEqual(OLDEST_FIRST);
  });

  const newestFirst: [string, () => Promise<number[]>][] = [
    ["the coach's list", async () => lbs((await coachPage()).weights)],
    [
      "the coach's feed",
      async () =>
        lbs(
          (await coachPage()).events
            .filter((e) => e.type === 'weight')
            .map((e) => e.ref as { weight_lbs: number }),
        ),
    ],
    [
      "the coach's client page",
      async () => {
        const page = await coach.getClientSummary(kim, maya, undefined, 'coach');
        return lbs(page.weight_logs ?? []);
      },
    ],
    [
      "the client's timeline",
      async () => {
        const query = { sinceDays: 30, lanes: ['body' as const], limit: 50 };
        const { events } = await new TimelineService(prisma).getTimeline(maya, query);
        return events.map((e) => (e.eventType === 'weight_logged' ? e.metadata.weightLbs : NaN));
      },
    ],
  ];
  it.each(newestFirst)(
    '%s: newest first, the newest of the last day first',
    async (_name, read) => {
      await storeWeek(maya);
      expect(await read()).toEqual(NEWEST_FIRST);
    },
  );

  it("what is said about the first and the last weight takes the day's first and the day's newest", async () => {
    await storeWeek(maya);
    const { context } = await roman.build({ id: maya, role: 'student' });
    expect(context.weight_trend.change_14d).toBe(-1.7);
    const [row] = (await scorecard.build({ userId: maya })).data;
    expect([row.starting_weight_lbs, row.current_weight_lbs]).toEqual([190.1, 188.4]);
    expect(await digest['_buildClientDigestData'](maya, 'daily')).toMatchObject({
      weightMetrics: [{ value: expect.stringContaining('188.4') }],
    });
    expect(await digest['_buildClientDigestData'](maya, 'weekly')).toMatchObject({
      weekStats: { weightDelta: expect.stringContaining('1.7') },
    });
    // The next weigh-in is measured against the newest one.
    await weight.logWeight(maya, { weight_lbs: 187.4, date: day(1) });
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0][3]).toEqual({ weight_lbs: 187.4, prior_weight_lbs: 188.4 });
  });

  it('three saved in the same moment: the last weight is the same one everywhere, by id', async () => {
    await store(ana, [
      [2, 1, 172.2, at(1, 8)],
      [3, 1, 172.3, at(1, 8)],
      [1, 1, 172.1, at(1, 8)],
    ]);
    expect(await digest['_buildClientDigestData'](ana, 'daily')).toMatchObject({
      weightMetrics: [{ value: expect.stringContaining('172.3') }],
    });
    const [row] = (await scorecard.build({ userId: ana })).data;
    expect([row.starting_weight_lbs, row.current_weight_lbs]).toEqual([172.1, 172.3]);
    expect(lbs((await weight.getHistory(ana, 30)).logs)).toEqual([172.1, 172.2, 172.3]);
  });

  it("the coach's list goes on after any row: none is left out and none comes twice", async () => {
    await storeWeek(maya);
    const { weights } = await coachPage();
    expect(lbs(weights)).toEqual(NEWEST_FIRST);
    for (const [i, row] of weights.entries()) {
      expect(lbs((await coachPage(row.id)).weights)).toEqual(NEWEST_FIRST.slice(i + 1));
    }
  });

  it('a page is 100 long, and the next one holds the rest: five a day for 26 days, one of them moved', async () => {
    const rows = Array.from({ length: 130 }, (_, k): Row => {
      const n = (k * 47) % 130;
      const back = 1 + Math.floor(n / 5);
      return [n, back, 150 + n / 10, at(back, 6 + 3 * (n % 5))];
    });
    const id = await store(maya, rows);
    await weight.updateWeight(maya, id(52), { date: day(3) });
    const first = (await coachPage()).weights;
    expect(first).toHaveLength(100);
    const second = (await coachPage(first[99].id)).weights;
    expect(second).toHaveLength(30);
    const all = await prisma.weightLog.findMany({ where: { user_id: maya } });
    all.sort(
      (a, b) =>
        b.date.getTime() - a.date.getTime() || b.logged_at.getTime() - a.logged_at.getTime(),
    );
    expect([...first, ...second].map((r) => r.id)).toEqual(all.map((r) => r.id));
  });

  it("the coach's 3-day trend takes the newest weigh-in of each day, and one day is one day", async () => {
    // Up day by day, by the newest of each day; on the last day the scale went down first.
    await store(maya, [
      [1, 3, 180, at(3, 8)],
      [2, 2, 181, at(2, 8)],
      [4, 1, 180.5, at(1, 12)],
      [3, 1, 182, at(1, 19)],
      [5, 1, 180.5, at(1, 7)],
    ]);
    // Three on one day are no three days.
    await store(ana, [
      [1, 1, 181, at(1, 12)],
      [2, 1, 182, at(1, 19)],
      [3, 1, 180, at(1, 7)],
    ]);
    // The newest of the last day is lower.
    await store(ben, [
      [1, 3, 180, at(3, 8)],
      [2, 2, 181, at(2, 8)],
      [4, 1, 182, at(1, 12)],
      [3, 1, 180.5, at(1, 19)],
      [5, 1, 182, at(1, 7)],
    ]);
    const alerts = await coach.getAlerts(kim, 'coach');
    expect(alerts.filter((a) => a.type === 'weight_increasing').map((a) => a.client_id)).toEqual([
      maya,
    ]);
    const { attention_needed } = await coach.getDashboardSummary(kim, 'coach');
    expect(
      attention_needed.filter((a) => a.reason === 'weight_flag').map((a) => a.client_id),
    ).toEqual([maya]);
  });

  it("the coach's brief compares the two newest weigh-ins, not the two logged last", async () => {
    await store(maya, [
      [2, 1, 195, at(1, 12)],
      [1, 1, 200, at(1, 19)],
      [3, 1, 188, at(1, 7)],
      // Typed in now for a day last week, and one for a day to come.
      [4, 9, 210, new Date()],
      [5, -30, 300, at(9, 8)],
    ]);
    await store(ben, [
      // Saved in the same moment: the id decides.
      [2, 1, 206, at(1, 8)],
      [5, 1, 235, at(1, 8)],
      [1, 1, 200, at(1, 8)],
      [4, 1, 221, at(1, 8)],
      [3, 1, 213, at(1, 8)],
    ]);
    const { summary } = await brief.generateBrief(kim, 'UTC', day(0));
    const flags = (summary?.action_items ?? []).filter((i) => i.type === 'weight_flag');
    expect(flags).toHaveLength(2);
    expect(flags).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          client_id: maya,
          detail: 'Weight change of 5.0 lbs needs review',
        }),
        expect.objectContaining({
          client_id: ben,
          detail: 'Weight change of 14.0 lbs needs review',
        }),
      ]),
    );
  });
});
