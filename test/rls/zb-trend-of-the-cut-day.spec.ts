import './zb-set-trend-of-the-cut-day';
/**
 * TIMELINE-PAGE-BE: a client reads the whole Timeline page by page, on a real database. Each row comes
 * exactly once, in one order: newest first; at one moment weigh-ins, streaks, finance, Build Week, missed
 * check-ins; inside a kind the one logged last first, then by id.
 *
 * The real controller and service run on the superuser connection, as the API does; point 6 also runs as the
 * API role `authenticated` (no RLS bypass). The order expected is worked out here, apart from the code.
 * Runs in rls-live-tests. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../src/prisma.service';
import { TimelineController } from '../../src/timeline/timeline.controller';
import { TimelineService } from '../../src/timeline/timeline.service';
import type { TimelineResponse } from '../../src/timeline/timeline.types';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('timeline-page-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

function stub<T>(value: unknown): T {
  return value as T;
}

const KINDS = ['weigh', 'streak', 'finance', 'week', 'miss'] as const;
interface Row {
  id: string;
  kind: (typeof KINDS)[number];
  at: Date;
  /** When a weigh-in was logged; it has a day and no hour. */
  logged?: Date;
}
const HOUR = 3_600_000;
const TODAY = new Date(new Date().toISOString().slice(0, 10)).getTime();
/** n days ago (UTC), at an hour of that day. */
const ago = (n: number, hour = 0) => new Date(TODAY - n * 24 * HOUR + hour * HOUR);
const row = (kind: Row['kind'], at: Date, logged?: Date): Row => ({
  id: randomUUID(),
  kind,
  at,
  logged,
});
const many = (n: number, make: (i: number) => Row) => Array.from({ length: n }, (_, i) => make(i));
const inOrder = (rows: Row[]) =>
  [...rows]
    .sort(
      (a, b) =>
        b.at.getTime() - a.at.getTime() ||
        KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) ||
        (b.logged?.getTime() ?? 0) - (a.logged?.getTime() ?? 0) ||
        (a.id < b.id ? 1 : -1),
    )
    .map((r) => r.id);

/** 51 rows of every kind the Timeline has; many of them at one moment. */
const life = () => [
  ...many(3, (i) => row('weigh', ago(2), ago(2, 7 + i))),
  // One day: five weigh-ins of the same millisecond, one before and one after them, and two signals on the
  // same moment as the day itself.
  ...many(5, () => row('weigh', ago(4), ago(4, 12))),
  row('weigh', ago(4), ago(4, 7)),
  row('weigh', ago(4), ago(3, 1)),
  row('streak', ago(4)),
  row('miss', ago(4)),
  // Eight signals of the same millisecond.
  ...many(2, () => row('streak', ago(5, 10))),
  ...many(2, () => row('finance', ago(5, 10))),
  row('week', ago(5, 10)),
  ...many(3, () => row('miss', ago(5, 10))),
  ...many(20, (i) => row('weigh', ago(6 + i), ago(6 + i, 8))),
  ...many(10, (i) => row('miss', ago(7 + i, 9))),
  row('streak', ago(20, 9)),
];

(DB_URL ? describe : describe.skip)('TIMELINE-PAGE-BE: the Timeline page by page', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const controller = new TimelineController(new TimelineService(prisma));
  // Fictional people, fresh ids per run. Maya and Ana are clients of coach Kim.
  const [kim, maya, ana] = Array.from({ length: 3 }, () => randomUUID());
  type Request = Parameters<TimelineController['getTimeline']>[0];

  const read = (who: string, limit: number, cursor?: string, lanes?: string) =>
    controller.getTimeline(stub<Request>({ user: { id: who } }), 365, lanes, cursor, limit);
  const idsOf = (pages: TimelineResponse[]) =>
    pages
      .flatMap((p) => p.events)
      .map((e) => Buffer.from(e.id, 'base64url').toString('utf8').split('_')[1]);
  type Change = (cursor: string) => string;
  /** Page after page, as the app reads them, until one says that it is the last. */
  const walk = async (
    who: string,
    limit: number,
    { lanes, from, change = (c) => c }: { lanes?: string; from?: string; change?: Change } = {},
  ) => {
    const pages: TimelineResponse[] = [];
    for (let cursor = from; pages.length === 0 || cursor; ) {
      pages.push(await read(who, limit, cursor, lanes));
      const next = pages[pages.length - 1].nextCursor;
      cursor = next ? change(next) : undefined;
      if (pages.length > 2500) throw new Error('the pages have no end');
    }
    return pages;
  };

  const put = async (user_id: string, rows: Row[]) => {
    const of = (kind: Row['kind']) => rows.filter((r) => r.kind === kind);
    // Stored in an order of their own: neither the right one nor its reverse.
    const mixed = (list: Row[]) =>
      [...list].sort((a, b) => (a.id.slice(9) < b.id.slice(9) ? 1 : -1));
    const signal = (
      kind: Row['kind'],
      signal_type: Prisma.ClientSignalCreateManyInput['signal_type'],
    ) => of(kind).map((r) => ({ id: r.id, user_id, signal_type, value: 7, recorded_at: r.at }));
    await prisma.weightLog.createMany({
      data: mixed(of('weigh')).map((r, i) => ({
        id: r.id,
        user_id,
        date: r.at,
        weight_lbs: 180 + (i % 9),
        logged_at: r.logged,
      })),
    });
    await prisma.clientSignal.createMany({
      data: [
        ...signal('streak', 'checkin_streak'),
        ...signal('finance', 'finance_milestone'),
        ...signal('miss', 'checkin_miss'),
      ].sort((a, b) => (a.id.slice(9) < b.id.slice(9) ? 1 : -1)),
    });
    for (const r of of('week')) {
      await prisma.buildWeekEnrollment.create({
        data: { id: r.id, user_id, status: 'completed', completed_at: r.at },
      });
    }
  };
  /** Finance signals Build Week sends: stored, never shown. */
  const putHidden = (user_id: string, n: number, recorded_at: Date) =>
    prisma.clientSignal.createMany({
      data: many(n, () => row('finance', recorded_at)).map(({ id }) => ({
        id,
        user_id,
        signal_type: 'finance_milestone' as const,
        value: 1,
        recorded_at,
        metadata: { source: 'build_week' },
      })),
    });
  const drop = async (r: Row) => {
    if (r.kind === 'weigh') await prisma.weightLog.delete({ where: { id: r.id } });
    else if (r.kind === 'week') await prisma.buildWeekEnrollment.delete({ where: { id: r.id } });
    else await prisma.clientSignal.delete({ where: { id: r.id } });
  };

  /** A cursor as the server gave it before this change: the first row not shown, by its moment and its id. */
  const oldShape: Change = (cursor) => {
    const { at, id } = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    return Buffer.from(JSON.stringify({ at, id })).toString('base64url');
  };
  const made = (mark: unknown) => Buffer.from(JSON.stringify(mark)).toString('base64url');

  beforeAll(async () => {
    for (const id of [kim, maya, ana]) {
      await prisma.user.create({
        data: {
          id,
          supabase_id: id,
          email: `${id}@example.test`,
          name: 'Live person',
          role: id === kim ? 'coach' : 'student',
          coach_id: id === kim ? null : kim,
        },
      });
    }
  });
  afterEach(async () => {
    const where = { user_id: { in: [maya, ana] } };
    await prisma.weightLog.deleteMany({ where });
    await prisma.clientSignal.deleteMany({ where });
    await prisma.buildWeekEnrollment.deleteMany({ where });
  });
  afterAll(() => prisma.$disconnect());

  it('point 1: every page size from 1 to 50 shows each row once, in one order, and with the same words', async () => {
    const rows = life();
    await put(maya, rows);
    await putHidden(maya, 3, ago(3, 9));
    const words = (await walk(maya, 50)).flatMap((p) => p.events);
    const wrong: number[] = [];
    for (let size = 1; size <= 50; size++) {
      const pages = await walk(maya, size);
      const right =
        JSON.stringify(idsOf(pages)) === JSON.stringify(inOrder(rows)) &&
        JSON.stringify(pages.flatMap((p) => p.events)) === JSON.stringify(words) &&
        pages.length === Math.ceil(rows.length / size);
      if (!right) wrong.push(size);
    }
    expect(wrong).toEqual([]);
  });

  it.each([
    ['body', ['weigh']],
    ['win', ['streak', 'finance', 'week']],
    ['win,friction', ['streak', 'finance', 'week', 'miss']],
  ])('point 1: the same with the lanes %s alone', async (lanes, kinds) => {
    const rows = life();
    await put(maya, rows);
    const expected = inOrder(rows.filter((r) => kinds.includes(r.kind)));
    for (const size of [1, 2, 3, 7, 20]) {
      expect(idsOf(await walk(maya, size, { lanes }))).toEqual(expected);
    }
  });

  it('point 2: more rows of one millisecond than a page or a read holds, cut by the border', async () => {
    const rows = [
      row('weigh', ago(1), ago(1, 8)),
      ...many(230, () => row('weigh', ago(2), ago(2, 12))),
      ...many(120, () => row('miss', ago(3, 9))),
      ...many(110, () => row('finance', ago(3, 9))),
      ...many(110, () => row('streak', ago(3, 9))),
      row('weigh', ago(9), ago(9, 8)),
    ];
    await put(maya, rows);
    await putHidden(maya, 5, ago(3, 9));
    for (const size of [7, 20, 50]) {
      expect(idsOf(await walk(maya, size))).toEqual(inOrder(rows));
    }
  });

  it('point 3: whatever row the next page begins with is removed in between: no other is lost or doubled', async () => {
    const rows = life();
    await put(maya, rows);
    const order = inOrder(rows);
    for (let shown = 1; shown < rows.length; shown++) {
      const gone = rows.find((r) => r.id === order[shown]);
      const first = await read(maya, shown);
      if (!gone || !first.nextCursor) throw new Error(`no row after ${shown}`);
      await drop(gone);
      const rest = await walk(maya, 7, { from: first.nextCursor });
      expect([shown, ...idsOf([first, ...rest])]).toEqual([
        shown,
        ...order.filter((id) => id !== gone.id),
      ]);
      await put(maya, [gone]);
    }
  });

  it.each<[string, (order: string[]) => Promise<string>]>([
    [
      'the last row shown is removed',
      async (order) => (await prisma.weightLog.delete({ where: { id: order[4] } })).id,
    ],
    [
      'the last row shown is moved to another day',
      async (order) =>
        (await prisma.weightLog.update({ where: { id: order[4] }, data: { date: ago(40) } })).id,
    ],
    [
      'the first row not shown is moved to another day',
      async (order) =>
        (await prisma.weightLog.update({ where: { id: order[5] }, data: { date: ago(40) } })).id,
    ],
    [
      'a wrong number is corrected',
      async (order) =>
        (await prisma.weightLog.update({ where: { id: order[5] }, data: { weight_lbs: 150 } })).id,
    ],
    [
      'a weigh-in is logged now for the day of the border',
      async () => {
        const late = row('weigh', ago(4), new Date());
        await put(maya, [late]);
        return late.id;
      },
    ],
    [
      'a weigh-in comes in late for the day of the border, logged before the others',
      async () => {
        const late = row('weigh', ago(4), ago(4, 5));
        await put(maya, [late]);
        return late.id;
      },
    ],
    [
      'a check-in is missed now',
      async () => {
        const now = row('miss', new Date());
        await put(maya, [now]);
        return now.id;
      },
    ],
  ])('point 3: %s between two pages: no other row is lost or doubled', async (_name, change) => {
    const rows = life();
    await put(maya, rows);
    const order = inOrder(rows);
    // Page 1 ends after two of the nine rows of one moment.
    const first = await read(maya, 5);
    const changed = await change(order);
    const rest = await walk(maya, 5, { from: first.nextCursor ?? undefined });
    expect(idsOf([first, ...rest]).filter((id) => id !== changed)).toEqual(
      order.filter((id) => id !== changed),
    );
  });

  it('point 4: a cursor of the server before this change goes on with the first row not shown', async () => {
    const rows = life();
    await put(maya, rows);
    for (let size = 1; size <= 20; size++) {
      expect(idsOf(await walk(maya, size, { change: oldShape }))).toEqual(inOrder(rows));
    }
    // Its row is gone: nothing is lost, and the rows of its moment come again rather than not at all.
    const order = inOrder(rows);
    const first = await read(maya, 5);
    await prisma.weightLog.delete({ where: { id: order[5] } });
    const from = oldShape(first.nextCursor ?? '');
    expect(idsOf(await walk(maya, 50, { from }))).toEqual(
      order.slice(3).filter((id) => id !== order[5]),
    );
  });

  it('point 4: the answer keeps its shape, and the server before this change can read the new cursor', async () => {
    const rows = life();
    await put(maya, rows);
    for (let shown = 1; shown <= 21; shown++) {
      const page = await read(maya, shown);
      expect(Object.keys(page).sort()).toEqual(['events', 'nextCursor', 'total']);
      expect(page.total).toBe(rows.length);
      const { events } = await read(maya, 1, page.nextCursor ?? undefined);
      expect(JSON.parse(Buffer.from(page.nextCursor ?? '', 'base64url').toString())).toMatchObject({
        at: events[0].at,
        id: events[0].id,
      });
    }
    const { events } = await read(maya, 50);
    expect([...new Set(events.map((e) => Object.keys(e).sort().join()))].sort()).toEqual([
      'at,body,eventType,id,lane,metadata,title',
      'at,eventType,id,lane,metadata,title',
    ]);
  });

  it('point 5: the last page says that it is the last, an exactly full one too', async () => {
    const rows = many(40, (i) => row(i % 2 ? 'weigh' : 'miss', ago(1 + i), ago(1 + i, 8)));
    await put(maya, rows);
    const pages = async (size: number) =>
      (await walk(maya, size)).map((p) => [p.events.length, p.nextCursor === null]);
    expect(await pages(20)).toEqual([
      [20, false],
      [20, true],
    ]);
    expect(await pages(40)).toEqual([[40, true]]);
    expect(await pages(39)).toEqual([
      [39, false],
      [1, true],
    ]);
    expect(await read(ana, 20)).toEqual({ events: [], nextCursor: null, total: 0 });
  });

  it("point 6: with somebody else's cursor or a made-up one a client reads only their own rows", async () => {
    const [hers, others] = [life(), life()];
    await put(maya, hers);
    const alone = await walk(maya, 5);
    // Ana weighs in on the same days, and last on the day Maya's pages are cut in.
    await put(ana, others);
    await prisma.weightLog.create({ data: { user_id: ana, date: ago(4), weight_lbs: 250 } });
    expect(await walk(maya, 5)).toEqual(alone);
    const own = new Set(hers.map((r) => r.id));
    const kinds = [
      'weight_logged',
      'checkin_streak_milestone',
      'finance_milestone',
      'build_week_complete',
      'missed_checkin',
      'coach_message',
    ];
    const cursors = [
      ...(await walk(ana, 3)).flatMap((p) => (p.nextCursor ? [p.nextCursor] : [])),
      ...others.flatMap((r) => {
        const id = Buffer.from(`${r.at.toISOString()}_${r.id}`).toString('base64url');
        const at = r.at.toISOString();
        return [{ at, id }, ...kinds.map((kind) => ({ at, id, kind, logged_at: at }))].map(made);
      }),
      ...['', 'x', '\u0000', "' OR 1=1 --", { not: '' }, null, 7].flatMap((odd) => [
        made({ at: ago(4), id: odd }),
        made({ at: odd, id: Buffer.from(`x_${ana}`).toString('base64url') }),
        made({ at: ago(4), id: Buffer.from(`x_${odd}`).toString('base64url'), kind: kinds[0] }),
        made({
          at: ago(4),
          id: Buffer.from(`x_${ana}`).toString('base64url'),
          kind: kinds[0],
          logged_at: odd,
        }),
        made(odd),
      ]),
      'not a cursor',
    ];
    let shown = 0;
    for (const cursor of cursors) {
      const ids = idsOf([await read(maya, 50, cursor)]);
      shown += ids.length;
      expect(ids.filter((id) => !own.has(id))).toEqual([]);
    }
    expect(shown).toBeGreaterThan(1000);
  });

  it('point 6: under row security the same pages come, and nothing of another client', async () => {
    const [hers, others] = [life(), life()];
    await put(maya, hers);
    await put(ana, others);
    /** The whole Timeline of `whose`, read by the API role `authenticated`, signed in as `who`. */
    const as = (who: string, whose: string) =>
      prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
        await tx.$executeRawUnsafe(
          `SELECT set_config('request.jwt.claims', $1, true), set_config('app.current_user_id', $2, true),
             set_config('app.current_user_role', 'student', true)`,
          JSON.stringify({ sub: who, role: 'authenticated' }),
          who,
        );
        const service = new TimelineService(stub<PrismaService>(tx));
        const pages: TimelineResponse[] = [];
        let cursor: string | undefined;
        do {
          const page = await service.getTimeline(whose, {
            sinceDays: 365,
            lanes: ['body', 'win', 'friction'],
            cursor,
            limit: 7,
          });
          pages.push(page);
          cursor = page.nextCursor ?? undefined;
        } while (cursor);
        return idsOf(pages);
      });
    expect(await as(maya, maya)).toEqual(inOrder(hers));
    expect(await as(maya, ana)).toEqual([]);
  });

  it('point 7: with 2,000 weigh-ins each comes once, and no page reads more rows than the first', async () => {
    const rows = many(2000, (i) => row('weigh', ago(1 + (i % 360)), ago(1 + (i % 360), i / 100)));
    await put(maya, rows);
    let reads: number[] = [];
    const counted = prisma.$extends({
      query: {
        weightLog: {
          async findMany({ args, query }) {
            const found = await query(args);
            reads.push(found.length);
            return found;
          },
        },
      },
    });
    const service = new TimelineService(stub<PrismaService>(counted));
    const pages: TimelineResponse[] = [];
    const most: number[] = [];
    let cursor: string | undefined;
    do {
      reads = [];
      const query = { sinceDays: 365, lanes: ['body' as const], cursor, limit: 50 };
      pages.push(await service.getTimeline(maya, query));
      most.push(reads.reduce((a, b) => a + b, 0));
      cursor = pages[pages.length - 1].nextCursor ?? undefined;
    } while (cursor);
    expect(idsOf(pages)).toEqual(inOrder(rows));
    expect(most[0]).toBe(200);
    expect(Math.max(...most)).toBe(200);
  });
});
