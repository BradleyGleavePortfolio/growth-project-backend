/**
 * EVENTS-PAGE-BE: the events of a community, page after page, on a real database. Coming events first and those that
 * began less than two hours ago, the earliest first, then the past ones, the newest first; each exactly once.
 *
 * Asked as the phone asks: the query through the pipe of main.ts, then the real controller, service and reads. The
 * order expected is worked out here, apart from the code. X is the coach; Ann is in space one, Ben in space two,
 * nobody in space three; Lea was X's client and has moved to coach Y.
 * Runs in rls-live-tests. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { randomUUID } from 'crypto';
import { HttpException, NotFoundException, ValidationPipe } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { CommunityAccessService } from '../../src/community/community-access.service';
import { ListEventsQueryDto } from '../../src/community/dto/community-event.dto';
import type { CommunityEventListResponse } from '../../src/community/dto/community-event.dto';
import { CommunityRepository } from '../../src/community/community.repository';
import { CommunityService } from '../../src/community/community.service';
import { CommunityEventsController } from '../../src/community/events/community-events.controller';
import { CommunityEventsRepository } from '../../src/community/events/community-events.repository';
import { CommunityEventsScheduler } from '../../src/community/events/community-events.scheduler';
import { CommunityEventsService } from '../../src/community/events/community-events.service';
import { CommunitySafetyService } from '../../src/community/safety/community-safety.service';
import { PrismaService } from '../../src/prisma.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('community-events-page-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

function stub<T>(value: unknown): T {
  return value as T;
}

// A busy machine is slow, not wrong: the usual 10 s for a case and 5 s for a transaction are too short there.
jest.setTimeout(60_000);
const LONG = { maxWait: 20_000, timeout: 60_000 };

const HOUR = 3_600_000;
const NOW = Date.now();
const inHours = (n: number) => new Date(NOW + n * HOUR);
const PAGE = 30; // what the phone gets: it names no size

interface Event {
  id: string;
  at: Date;
  space: string | null;
  by: string;
}
type Query = { before?: string; limit?: string; cohort_id?: string; state?: string };

const up = (a: Event, b: Event) => a.at.getTime() - b.at.getTime() || (a.id < b.id ? -1 : 1);
/** As a list opened at `now` shows them: what began less than two hours before still stands with the coming ones. */
const inOrder = (events: Event[], now = NOW, parted = now - 2 * HOUR) => [
  ...events.filter((e) => e.at.getTime() >= parted).sort(up),
  ...events.filter((e) => e.at.getTime() < parted).sort((a, b) => up(b, a)),
];
/** The server's clock stands at this moment; its timers run on. */
const clock = (now: number) =>
  jest.useFakeTimers({
    now,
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
const ids = (events: { id: string }[]) => events.map((e) => e.id);

(DB_URL ? describe : describe.skip)('EVENTS-PAGE-BE: the events, page by page', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const apart = new PrismaService({ datasources: { db: { url: DB_URL } } }); // CI gives a client one connection
  const [X, Y, ann, ben, lea] = Array.from({ length: 5 }, () => randomUUID());
  const [ws, other, one, two, three] = Array.from({ length: 5 }, () => randomUUID());
  const pipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  });

  const routeOn = (db: PrismaService) =>
    new CommunityEventsController(
      new CommunityEventsService(
        new CommunityAccessService(db),
        new CommunityEventsRepository(db),
        stub(null),
        stub(null),
        new CommunitySafetyService(db),
      ),
    );
  type Request = Parameters<CommunityEventsController['list']>[0];
  const ask = async (who: string, query: Query = {}, db = prisma, community = ws) =>
    routeOn(db).list(
      stub<Request>({ user: { id: who, role: who === X || who === Y ? 'coach' : 'student' } }),
      community,
      (await pipe.transform(query, {
        type: 'query',
        metatype: ListEventsQueryDto,
      })) as ListEventsQueryDto,
    );
  /** Page after page, as the phone reads them, until one says that it is the last. */
  const walk = async (who: string, query: Query = {}, db = prisma) => {
    const pages: CommunityEventListResponse[] = [];
    let before = query.before;
    do {
      pages.push(await ask(who, { ...query, ...(before ? { before } : {}) }, db));
      before = pages[pages.length - 1].next_before ?? undefined;
      if (pages.length > 200) throw new Error('the pages have no end');
    } while (before);
    return pages;
  };
  const shown = (pages: CommunityEventListResponse[]) => ids(pages.flatMap((p) => p.events));

  const event = (at: Date, space: string | null = null, by = X): Event => ({
    id: randomUUID(),
    at,
    space,
    by,
  });
  /**
   * n events in the order the coach reads them, the first `coming` still to come, the others long begun. Each two
   * of them begin at one moment, the 30th with the 31st and the 60th with the 61st: a page border falls between
   * them.
   */
  const story = (n: number, coming: number) =>
    Array.from({ length: n }, (_, i) => {
      const hours = 1 + Math.floor((i + 1) / 2);
      return event(inHours(i < coming ? hours : -hours - 2));
    });
  const put = async (events: Event[]) => {
    // Stored in an order of their own.
    const mixed = [...events].sort((a, b) => (a.id.slice(9) < b.id.slice(9) ? 1 : -1));
    await prisma.communityEvent.createMany({
      data: mixed.map((e) => ({
        id: e.id,
        workspace_id: ws,
        cohort_id: e.space,
        created_by_id: e.by,
        title: 'Live session',
        starts_at: e.at,
      })),
    });
    return events;
  };

  beforeAll(async () => {
    const coachOf: Record<string, string | null> = {
      [X]: null,
      [Y]: null,
      [ann]: X,
      [ben]: X,
      [lea]: Y,
    };
    for (const id of [X, Y, ann, ben, lea]) {
      await prisma.user.create({
        data: {
          id,
          supabase_id: id,
          email: `${id}@example.test`,
          name: 'Live person',
          role: coachOf[id] ? 'student' : 'coach',
          coach_id: coachOf[id],
        },
      });
    }
    for (const [id, coach_id] of [
      [ws, X],
      [other, Y],
    ]) {
      await prisma.communityWorkspace.create({ data: { id, coach_id, name: 'Live', slug: id } });
    }
    for (const id of [one, two, three]) {
      await prisma.communityCohort.create({ data: { id, workspace_id: ws, name: id } });
    }
    for (const [user_id, cohort_id] of [
      [ann, one],
      [ben, two],
    ]) {
      await prisma.communityMembership.create({
        data: { workspace_id: ws, cohort_id, user_id, role: 'student', status: 'active' },
      });
    }
  });
  afterEach(async () => {
    jest.useRealTimers();
    await prisma.communityEvent.deleteMany({ where: { workspace_id: ws } });
    await prisma.userBlock.deleteMany({ where: { blocker_id: { in: [ann, ben] } } });
  });
  afterAll(() => Promise.all([prisma.$disconnect(), apart.$disconnect()]));

  it('the mark of a full page is taken back, and the next page goes on after it', async () => {
    const events = inOrder(await put(story(31, 20)));
    const first = await ask(X);
    expect(first.events).toHaveLength(PAGE);
    const second = await ask(X, { before: first.next_before ?? '' });
    expect(ids(second.events)).toEqual([events[30].id]);
    expect(second.next_before).toBeNull();
  });

  it('coming events first, the nearest first, then the past ones, the newest first', async () => {
    const events = await put([-3, 5, -30, 2, -4, 700].map((h) => event(inHours(h))));
    const [ago3, in5, ago30, in2, ago4, in700] = ids(events);
    const page = await ask(X);
    expect(ids(page.events)).toEqual([in2, in5, in700, ago3, ago4, ago30]);
    expect(Object.keys(page).sort()).toEqual(['events', 'next_before']);
    expect(page.next_before).toBeNull();
  });

  it('an event that has begun stays on top for two hours, whatever its end says, then it is past', async () => {
    const events = await put([
      ...[-2 - 1 / 3600, -2, -1, -1, -1 / 60, -50].map((h) => event(inHours(h))),
      ...Array.from({ length: 35 }, (_, i) => event(inHours(24 * (i + 1)))),
    ]);
    const [past, twoHours, one, sameHour, minute, old] = ids(events);
    await prisma.communityEvent.update({
      where: { id: minute },
      data: { ends_at: inHours(-1 / 120) },
    });
    clock(NOW);
    const weeks = ids(events.slice(6));
    const order = [twoHours, ...[one, sameHour].sort(), minute, ...weeks, past, old];
    expect(ids((await ask(X)).events)).toEqual(order.slice(0, PAGE));
    for (const limit of ['1', '2', '3', '7', '30']) {
      expect([limit, ...shown(await walk(X, { limit }))]).toEqual([limit, ...order]);
    }
  });

  it.each([
    [30, 30],
    [31, 31],
    [31, 10],
    [60, 30],
    [60, 0],
    [61, 45],
    [61, 0],
  ])('%i events, %i still to come: each once, and the last page says so', async (n, coming) => {
    const events = inOrder(await put(story(n, coming)));
    const pages = await walk(X);
    expect(shown(pages)).toEqual(ids(events));
    expect(pages.map((p) => p.events.length)).toEqual(
      Array.from({ length: Math.ceil(n / PAGE) }, (_, i) => Math.min(PAGE, n - i * PAGE)),
    );
  });

  it('the same with pages of 1, 2, 7 and 100, and with many events at one moment', async () => {
    const events = inOrder(
      await put([
        ...story(23, 12),
        ...[3, 3, 3, 3, 3, -8, -8, -8, -8].map((h) => event(inHours(h))),
      ]),
    );
    for (const limit of ['1', '2', '7', '100']) {
      expect([limit, ...shown(await walk(X, { limit }))]).toEqual([limit, ...ids(events)]);
    }
  });

  it('an event that begins between two pages comes once', async () => {
    const events = inOrder(await put(story(31, 20)));
    clock(NOW);
    const first = await ask(X, { limit: '5' });
    clock(NOW + 4 * HOUR); // the first six have begun, some of them more than two hours ago
    const rest = await walk(X, { limit: '5', before: first.next_before ?? '' });
    expect(shown([first, ...rest])).toEqual(ids(events));
    // A list opened now begins with what still comes or began less than two hours ago.
    expect(shown(await walk(X))).toEqual(ids(inOrder(events, NOW + 4 * HOUR)));
  });

  it.each<[string, boolean, (next: Event) => Promise<unknown>]>([
    ['removed', true, (e) => prisma.communityEvent.delete({ where: { id: e.id } })],
    [
      'canceled',
      true,
      (e) =>
        prisma.communityEvent.update({ where: { id: e.id }, data: { canceled_at: new Date() } }),
    ],
    [
      'moved to another day',
      false,
      (e) =>
        prisma.communityEvent.update({ where: { id: e.id }, data: { starts_at: inHours(900) } }),
    ],
  ])(
    'the event the next page begins with is %s: no other is lost or doubled',
    async (_name, gone, change) => {
      for (const [coming, cut] of [
        [40, 30], // the border among the coming ones
        [30, 30], // between coming and past
        [10, 30], // among the past ones
      ]) {
        const events = inOrder(await put(story(61, coming)));
        const first = await ask(X);
        await change(events[cut]);
        const rest = await walk(X, { before: first.next_before ?? '' });
        expect(shown([first, ...rest]).filter((id) => id !== events[cut].id)).toEqual(
          ids(events).filter((id) => id !== events[cut].id),
        );
        if (gone) expect(shown(rest)).not.toContain(events[cut].id);
        await prisma.communityEvent.deleteMany({ where: { workspace_id: ws } });
      }
    },
  );

  it('a new event between two pages doubles and loses nothing', async () => {
    const events = inOrder(await put(story(61, 40)));
    const first = await ask(X);
    const added = ids(await put([event(inHours(1)), event(inHours(20)), event(inHours(-3))]));
    const rest = await walk(X, { before: first.next_before ?? '' });
    const all = shown([first, ...rest]);
    expect(all.filter((id) => !added.includes(id))).toEqual(ids(events));
    expect(new Set(all).size).toBe(all.length);
  });

  it('a mark from the server before this change, the time alone, goes on in the order it was given in', async () => {
    const oldest = (await put(Array.from({ length: 61 }, (_, i) => event(inHours(i - 40))))).sort(
      up,
    );
    const before = oldest[29].at.toISOString();
    const pages = await walk(X, { before });
    expect(shown(pages)).toEqual(ids(oldest.slice(30)));
    expect(pages.map((p) => p.events.length)).toEqual([30, 1]);
  });

  it('a client reads the events for all and of their one space of three, on every page', async () => {
    const events = inOrder(
      await put(story(96, 50).map((e, i) => ({ ...e, space: [null, one, two, three][i % 4] }))),
    );
    const of = (...spaces: (string | null)[]) =>
      ids(events.filter((e) => spaces.includes(e.space)));
    expect(shown(await walk(X))).toEqual(of(null, one, two, three));
    for (const limit of ['30', '7']) {
      expect(shown(await walk(ann, { limit }))).toEqual(of(null, one));
      expect(shown(await walk(ben, { limit }))).toEqual(of(null, two));
      expect(shown(await walk(ann, { limit, cohort_id: one }))).toEqual(of(one));
      expect(shown(await walk(X, { limit, cohort_id: three }))).toEqual(of(three));
    }
    const mark = (await ask(X, { limit: '9' })).next_before ?? '';
    expect(await ask(ann, { cohort_id: two, before: mark })).toEqual({
      events: [],
      next_before: null,
    });
    expect(shown(await walk(ann, { before: mark }))).toEqual(
      ids(events.slice(9).filter((e) => e.space === null || e.space === one)),
    );
  });

  it('a space that is closed between two pages takes its events along, the others go on', async () => {
    const events = inOrder(
      await put(story(61, 40).map((e, i) => ({ ...e, space: [null, one, two][i % 3] }))),
    );
    const ofBoth = { workspace_id: ws, cohort_id: two, user_id: ann };
    await prisma.communityMembership.create({
      data: { ...ofBoth, role: 'student', status: 'active' },
    });
    const first = await ask(ann, { limit: '9' });
    expect(ids(first.events)).toEqual(ids(events.slice(0, 9)));
    await prisma.communityCohort.update({ where: { id: one }, data: { status: 'archived' } });
    const rest = await walk(ann, { limit: '9', before: first.next_before ?? '' });
    await prisma.communityCohort.update({ where: { id: one }, data: { status: 'active' } });
    await prisma.communityMembership.deleteMany({ where: ofBoth });
    expect(shown(rest)).toEqual(ids(events.slice(9).filter((e) => e.space !== one)));
  });

  it('the filter by state holds on every page', async () => {
    const events = inOrder(await put(story(61, 40)));
    const live = events.filter((_, i) => i % 3 === 0);
    await prisma.communityEvent.updateMany({
      where: { id: { in: ids(live) } },
      data: { state: 'live' },
    });
    expect(shown(await walk(X, { state: 'live', limit: '4' }))).toEqual(ids(live));
  });

  it('an event by a blocked person or by a client who left drops out, and the page is never the last by it', async () => {
    const events = inOrder(await put(story(61, 40).map((e) => ({ ...e }))));
    const by = async (from: number, to: number, person: string) => {
      const which = ids(events.slice(from, to));
      await prisma.communityEvent.updateMany({
        where: { id: { in: which } },
        data: { created_by_id: person },
      });
      return which;
    };
    const left = await by(28, 30, lea);
    const bens = await by(30, 32, ben);
    const without = (...gone: string[][]) => ids(events).filter((id) => !gone.flat().includes(id));
    expect(shown(await walk(ann))).toEqual(without(left));
    await prisma.userBlock.create({ data: { blocker_id: ann, blocked_id: ben } });
    const pages = await walk(ann);
    expect(shown(pages)).toEqual(without(left, bens));
    expect(pages.map((p) => p.events.length)).toEqual([28, 28, 1]);
    // The other way round: Ben does not see what Ann made.
    const anns = await by(0, 30, ann);
    const forBen = await walk(ben);
    expect(forBen[0]).toEqual({ events: [], next_before: expect.any(String) });
    expect(shown(forBen)).toEqual(without(anns));
  });

  it('another coach reads nothing, on the first page and with a mark of this community', async () => {
    await put(story(31, 20));
    const before = (await ask(X)).next_before ?? '';
    for (const who of [Y, lea]) {
      await expect(ask(who)).rejects.toBeInstanceOf(NotFoundException);
      await expect(ask(who, { before })).rejects.toBeInstanceOf(NotFoundException);
    }
    expect(await ask(Y, { before }, prisma, other)).toEqual({ events: [], next_before: null });
  });

  it('a made-up mark is refused or read, never an error of the server, and opens no other space', async () => {
    const events = await put(story(40, 20).map((e, i) => ({ ...e, space: i % 2 ? one : two })));
    const mine = new Set(ids(events.filter((e) => e.space === one)));
    const real = (await ask(X, { limit: '9' })).next_before ?? '';
    const id = events[0].id;
    const day = '2026-07-01T10:00:00.000Z';
    const [first, last] = ['0000-01-01T00:00:00.000Z', '9999-12-31T23:59:59.999Z'];
    const marks = [
      // Read: places and times nobody was given.
      ...[first, day, last],
      ...[first, day, last].flatMap((now) => [`${last}_${id}_${now}`, `${first}_${id}_${now}`]),
      real.replace(/_.*_/, `_${randomUUID()}_`),
      '2026-02-30T10:00:00.000Z',
      // Refused.
      ...[
        'x',
        '0',
        '-1',
        '\u0000',
        "' OR 1=1 --",
        '2026',
        '2026-13-45T10:00:00.000Z',
        '2026-07-01',
        id,
      ],
      ...[
        '+275760-09-13T00:00:00.000Z',
        `${day}_`,
        `${day}_${id}`,
        `_${id}_${day}`,
        `${day}_x_${day}`,
      ],
      ...[`${day}_${id}_2026-07-01T25:00:00.000Z`, `${day}_${id.replace(/-/g, '')}_${day}`],
      ...[real.slice(1), real.slice(0, -1), `${real}0`, `${real}\n`, `${real}_${real}`],
    ];
    let read = 0;
    for (const before of marks) {
      const answer = await ask(ann, { before }).catch((e: unknown) => {
        if (e instanceof HttpException && e.getStatus() === 400) return null;
        throw new Error(`${JSON.stringify(before)}: ${String(e)}`);
      });
      for (const e of answer?.events ?? []) {
        read++;
        expect(mine.has(e.id)).toBe(true);
      }
    }
    expect(read).toBeGreaterThan(100); // the first ones are read
  });

  it('under row security the same pages come, and nothing for another coach', async () => {
    const events = inOrder(
      await put(story(61, 40).map((e, i) => ({ ...e, space: i % 3 ? one : null }))),
    );
    /** The pages read by the API role `authenticated`, signed in as `who`, the rights of `asked`. */
    const as = (who: string, asked: string) =>
      apart.$transaction(async (tx: Prisma.TransactionClient) => {
        await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
        await tx.$executeRawUnsafe(
          `SELECT set_config('request.jwt.claims', $1, true), set_config('app.current_user_id', $2, true),
             set_config('app.current_user_role', $3, true)`,
          JSON.stringify({ sub: who, role: 'authenticated' }),
          who,
          who === X || who === Y ? 'coach' : 'student',
        );
        const reads = new CommunityEventsRepository(stub<PrismaService>(tx));
        const service = new CommunityEventsService(
          new CommunityAccessService(prisma),
          reads,
          stub(null),
          stub(null),
          new CommunitySafetyService(prisma),
        );
        const pages: CommunityEventListResponse[] = [];
        let before: string | undefined;
        do {
          const user = { id: asked, role: asked === X ? 'coach' : 'student' };
          pages.push(await service.list(stub(user), ws, stub({ before, limit: '9' })));
          before = pages[pages.length - 1].next_before ?? undefined;
        } while (before && pages.length < 30);
        return shown(pages);
      }, LONG);
    expect(await as(X, X)).toEqual(ids(events));
    expect(await as(ann, ann)).toEqual(ids(events));
    expect(await as(Y, X)).toEqual([]);
    expect(await as(ben, X)).toEqual(ids(events.filter((e) => e.space === null)));
  });

  it("a client's Today keeps the next event on its last day, after the minute job has moved it on", async () => {
    process.env.FEATURE_COMMUNITY_API = 'true';
    const reads = new CommunityService(
      prisma,
      new CommunityRepository(prisma),
      new CommunitySafetyService(prisma),
    );
    const today = async (id: string) =>
      (await reads.getToday(stub({ id, role: 'student' }))).event?.id ?? null;
    const job = new CommunityEventsScheduler(
      new CommunityEventsService(
        new CommunityAccessService(prisma),
        new CommunityEventsRepository(prisma),
        stub({ broadcastCommunityEvent: async () => undefined }),
        stub(null),
        new CommunitySafetyService(prisma),
      ),
    );
    const [tonight, bens, nextWeek] = ids(
      await put([event(inHours(5)), event(inHours(3), two), event(inHours(24 * 7))]),
    );
    const states = async () =>
      Promise.all(
        [tonight, bens, nextWeek].map(
          async (id) => (await prisma.communityEvent.findUniqueOrThrow({ where: { id } })).state,
        ),
      );
    expect([await today(ann), await today(ben)]).toEqual([tonight, bens]);
    await job.runOnce(new Date());
    expect(await states()).toEqual(['tomorrow', 'tomorrow', 'scheduled']);
    expect([await today(ann), await today(ben)]).toEqual([tonight, bens]);
    // Canceled, it leaves; begun, it leaves too, as before.
    await prisma.communityEvent.update({ where: { id: bens }, data: { canceled_at: new Date() } });
    expect(await today(ben)).toBe(tonight);
    await prisma.communityEvent.update({
      where: { id: tonight },
      data: { starts_at: inHours(-1) },
    });
    expect(await today(ben)).toBe(nextWeek);
    await job.runOnce(new Date());
    expect(await states()).toEqual(['live', 'tomorrow', 'scheduled']);
    expect([await today(ann), await today(ben)]).toEqual([nextWeek, nextWeek]);
  });
});
