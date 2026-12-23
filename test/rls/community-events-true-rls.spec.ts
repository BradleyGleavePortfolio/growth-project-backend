/**
 * EVENTS-TRUE-BE: a live event without a recording can be closed, the list goes on after the
 * thirtieth event, a create sent twice makes one event, progress in a challenge is saved. The real
 * routes, services and minute job on the replayed migration chain, over HTTP with the API's own
 * validation pipe (src/main.ts) and error filter (src/filters/http-exception.filter.ts), so every
 * status and code below is one the server sends. Only the login, the live update channel and the
 * push are stand-ins; the last two count what would go out. Made-up people: coaches Kim and Lee,
 * client Ann, a new community for every case. Gate: TEST_DATABASE_URL; without it: skip, except in CI.
 */
import { randomUUID } from 'crypto';
import { ExecutionContext, INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Prisma } from '@prisma/client';
import { JwtAuthGuard } from '../../src/auth/auth.guard';
import { CommunityChallengesController } from '../../src/community/challenges/community-challenges.controller';
import { CommunityChallengesRepository } from '../../src/community/challenges/community-challenges.repository';
import { CommunityChallengesService } from '../../src/community/challenges/community-challenges.service';
import { CommunityAccessService } from '../../src/community/community-access.service';
import { CommunityEventsController } from '../../src/community/events/community-events.controller';
import { CommunityEventsRepository } from '../../src/community/events/community-events.repository';
import { CommunityEventsScheduler } from '../../src/community/events/community-events.scheduler';
import { CommunityEventsService } from '../../src/community/events/community-events.service';
import { CommunitySafetyService } from '../../src/community/safety/community-safety.service';
import { HttpExceptionFilter } from '../../src/filters/http-exception.filter';
import { PrismaService } from '../../src/prisma.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('community-events-true: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

type Page = { events: { id: string; starts_at: string }[]; next_before: string | null };
type Ping = [unknown, string, { eventId: string; fromState: string; toState: string }];

(DB_URL ? describe : describe.skip)('EVENTS-TRUE-BE (live)', () => {
  // The runner hands out one connection; two requests at the same moment need more.
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=8');
  const prisma = new PrismaService({ datasources: { db: { url } } });
  const access = new CommunityAccessService(prisma);
  const safety = new CommunitySafetyService(prisma);
  const pinged: Ping[] = [];
  const pushed = jest.fn(async () => undefined);
  type Deps = ConstructorParameters<typeof CommunityChallengesService>;
  const realtime = stub<Deps[3]>({
    broadcastCommunityEvent: async (...ping: Ping) => void pinged.push(ping),
  });
  const push = stub<Deps[4]>({ sendCommunityPush: pushed });
  const repo = new CommunityEventsRepository(prisma);
  const events = new CommunityEventsService(access, repo, realtime, push, safety);
  const minuteJob = new CommunityEventsScheduler(events);
  const steps = new CommunityChallengesRepository(prisma);
  const reports = stub<Deps[2]>({});
  const challenges = new CommunityChallengesService(access, steps, reports, realtime, push, safety);

  let app: INestApplication;
  beforeAll(async () => {
    for (const flag of ['API', 'EVENTS', 'CHALLENGES']) {
      process.env[`FEATURE_COMMUNITY_${flag}`] = 'true';
    }
    const login = async (ctx: ExecutionContext) => {
      const req = ctx.switchToHttp().getRequest();
      req.user = await prisma.user.findUnique({ where: { id: req.headers.authorization } });
      return true;
    };
    const module = await Test.createTestingModule({
      controllers: [CommunityEventsController, CommunityChallengesController],
      providers: [
        { provide: CommunityEventsService, useValue: events },
        { provide: CommunityChallengesService, useValue: challenges },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: login })
      .compile();
    app = module.createNestApplication({ logger: false });
    const strict = { whitelist: true, forbidNonWhitelisted: true, transform: true };
    app.useGlobalPipes(new ValidationPipe(strict));
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.listen(0, '127.0.0.1');
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    await app?.close();
    await prisma.$disconnect();
  });

  const call = async (who: string, method: string, path: string, body?: object, key?: string) => {
    const headers = { 'content-type': 'application/json', authorization: who };
    if (key !== undefined) Object.assign(headers, { 'idempotency-key': key });
    const send = { method, headers, body: body && JSON.stringify(body) };
    const res = await fetch(`${await app.getUrl()}/community/${path}`, send);
    return { status: res.status, body: await res.json() };
  };
  const refusal = (statusCode: number, code: string) => ({
    status: statusCode,
    body: expect.objectContaining({ statusCode, code }),
  });
  const person = async (role: 'coach' | 'student' | 'owner', coach_id: string | null = null) => {
    const id = randomUUID();
    const data = { supabase_id: id, email: `${id}@example.test`, name: 'Live person', role };
    return (await prisma.user.create({ data: { id, coach_id, ...data } })).id;
  };
  /** A coach with a community of their own. */
  const community = async () => {
    const coach_id = await person('coach');
    const data = { coach_id, name: 'Live community', slug: randomUUID() };
    return { coach: coach_id, ws: (await prisma.communityWorkspace.create({ data })).id };
  };
  type Home = Awaited<ReturnType<typeof community>>;
  const space = async (workspace_id: string, name = 'Morning') =>
    (await prisma.communityCohort.create({ data: { workspace_id, name, status: 'active' } })).id;
  /** A client of the coach, a member of one space: that opens the community too. */
  const client = async ({ coach, ws }: Home, cohort_id: string) => {
    const user_id = await person('student', coach);
    const data = { workspace_id: ws, cohort_id, user_id };
    await prisma.communityMembership.create({
      data: { ...data, role: 'student', status: 'active' },
    });
    return user_id;
  };
  const HOUR = 3_600_000;
  const NOW = Date.now();
  const inHours = (hours: number) => new Date(NOW + hours * HOUR);
  type Fields = Partial<Prisma.CommunityEventUncheckedCreateInput>;
  const eventIn = ({ coach, ws }: Home, more: Fields = {}) => {
    const data = { workspace_id: ws, created_by_id: coach, title: 'Form workshop' };
    return prisma.communityEvent.create({ data: { ...data, starts_at: inHours(-1), ...more } });
  };
  const stored = (id: string) => prisma.communityEvent.findUniqueOrThrow({ where: { id } });
  /** The live updates about one event, as [name, from, to]. */
  const told = (id: string) =>
    pinged
      .filter(([, , payload]) => payload.eventId === id)
      .map(([, name, { fromState, toState }]) => [name, fromState, toState]);
  const moved = (from: string, to = 'reflected') => ['community.event.state_changed', from, to];
  const reflect = (who: string, id: string) => call(who, 'POST', `events/${id}/reflect`, {});

  describe('closing', () => {
    it.each(['live', 'replay'] as const)(
      'Kim closes a workshop from %s: it says reflected, RSVP is closed, nobody gets a push',
      async (state) => {
        const kim = await community();
        const ann = await client(kim, await space(kim.ws));
        const live_url = state === 'replay' ? 'https://vimeo.com/12345' : null;
        const { id } = await eventIn(kim, { state, live_url });
        const { status, body } = await reflect(kim.coach, id);
        expect(status).toBe(201);
        const row = await stored(id);
        expect(row).toMatchObject({ state: 'reflected', reflected_at: expect.any(Date) });
        expect(body.event).toMatchObject({
          state: 'reflected',
          external_url: live_url,
          reflected_at: row.reflected_at?.toISOString(),
          updated_at: row.updated_at.toISOString(),
        });
        expect(await call(ann, 'POST', `events/${id}/rsvp`, { status: 'going' })).toMatchObject(
          refusal(400, 'community.event.rsvp_closed'),
        );
        expect(told(id)).toEqual([moved(state)]);
        expect(pushed).not.toHaveBeenCalled();
      },
    );

    it.each(['scheduled', 'tomorrow'] as const)(
      'one that has not begun (%s) is refused by the button and by PATCH; nothing changes',
      async (state) => {
        const kim = await community();
        const event = await eventIn(kim, { state, starts_at: inHours(20) });
        const refused = refusal(400, 'community.event.illegal_transition');
        expect(await reflect(kim.coach, event.id)).toMatchObject(refused);
        const patch = await call(kim.coach, 'PATCH', `events/${event.id}`, { state: 'reflected' });
        expect(patch).toMatchObject(refused);
        expect(await stored(event.id)).toEqual(event);
        expect(told(event.id)).toEqual([]);
      },
    );

    it('two taps that both read "live", and one after a lost answer: one change, told once, all hear "closed"', async () => {
      const kim = await community();
      const { id } = await eventIn(kim, { state: 'live' });
      // The first request holds the row it read until the second one has read it too.
      const read = repo.findById.bind(repo);
      let release = () => {};
      const bothRead = new Promise<void>((done) => (release = done));
      let reads = 0;
      jest.spyOn(repo, 'findById').mockImplementation(async (eventId) => {
        const row = await read(eventId);
        if (++reads === 1) await bothRead;
        release();
        return row;
      });
      const [one, two] = await Promise.all([reflect(kim.coach, id), reflect(kim.coach, id)]);
      expect(one).toMatchObject({ status: 201, body: { event: { state: 'reflected' } } });
      expect(two).toEqual(one);
      expect(await reflect(kim.coach, id)).toEqual(one);
      expect(told(id)).toEqual([moved('live')]);
    });

    it('the minute job and a tap at the same moment: each change is told once, closed stays closed', async () => {
      const kim = await community();
      for (let round = 0; round < 8; round += 1) {
        const { id } = await eventIn(kim, { state: 'tomorrow' });
        const [, tap] = await Promise.all([minuteJob.runOnce(), reflect(kim.coach, id)]);
        // The tap read "tomorrow" (refused) or "live" (closed).
        const won = tap.status === 201;
        if (!won) expect(tap).toMatchObject(refusal(400, 'community.event.illegal_transition'));
        expect((await stored(id)).state).toBe(won ? 'reflected' : 'live');
        const changes = [moved('tomorrow', 'live'), ...(won ? [moved('live')] : [])];
        expect(told(id).sort()).toEqual(changes.sort());
      }
    });

    it('a job that still holds the row as "tomorrow" cannot open an event closed meanwhile', async () => {
      const kim = await community();
      const { id } = await eventIn(kim, { state: 'tomorrow' });
      const due = await repo.findDueForLive(new Date(), 100);
      await minuteJob.runOnce();
      expect((await reflect(kim.coach, id)).status).toBe(201);
      jest.spyOn(repo, 'findDueForLive').mockResolvedValue(due);
      await minuteJob.runOnce();
      expect((await stored(id)).state).toBe('reflected');
      expect(told(id)).toEqual([moved('tomorrow', 'live'), moved('live')]);
    });
  });

  describe('the list', () => {
    /** `count` events, newest date first: 28 to come, then four that began in the same second. */
    const fill = async ({ coach, ws }: Home, count: number) => {
      const rows = Array.from({ length: count }, (_, i) => ({
        id: randomUUID(),
        workspace_id: ws,
        created_by_id: coach,
        title: `Workshop ${i}`,
        starts_at: inHours(i < 28 ? 28 - i : Math.min(-1, 30 - i)),
      }));
      // Written in a mixed order, so the order read back is the list's own.
      const data = [...rows].sort((a, b) => (a.id < b.id ? -1 : 1));
      await prisma.communityEvent.createMany({ data });
      return rows;
    };
    const list = (who: string, ws: string, before?: string) => {
      const more = before === undefined ? '' : `?before=${encodeURIComponent(before)}`;
      return call(who, 'GET', `workspaces/${ws}/events${more}`);
    };
    /** Every page; the text of next_before goes back as it came, as the phone does it. */
    const walk = async (who: string, ws: string) => {
      const pages: Page[] = [];
      for (let next: string | null | undefined; next !== null && pages.length < 9; ) {
        const { status, body } = await list(who, ws, next);
        expect(status).toBe(200);
        pages.push(body);
        next = pages[pages.length - 1].next_before;
      }
      return pages;
    };

    it.each([
      [0, [0]],
      [29, [29]],
      [30, [30]],
      [31, [30, 1]],
      [40, [30, 10]],
      [61, [30, 30, 1]],
    ])('%i events: each once, the coming ones first, null after the last', async (n, sizes) => {
      const kim = await community();
      const rows = await fill(kim, n);
      const pages = await walk(kim.coach, kim.ws);
      expect(pages.map((p) => p.events.length)).toEqual(sizes);
      const listed = pages.flatMap((p) => p.events);
      expect(listed.map((e) => e.id).sort()).toEqual(rows.map((r) => r.id).sort());
      const dates = rows.map((r) => r.starts_at.toISOString());
      expect(listed.map((e) => e.starts_at)).toEqual(dates);
      const body = { title: 'Members night', starts_at: inHours(48).toISOString() };
      const made = await call(kim.coach, 'POST', `workspaces/${kim.ws}/events`, body);
      expect((await list(kim.coach, kim.ws)).body.events[0].id).toBe(made.body.event.id);
    });

    it('page two of a member holds only what that member may see', async () => {
      const kim = await community();
      const [mine, other] = [await space(kim.ws), await space(kim.ws, 'Evening')];
      const ann = await client(kim, mine);
      const rows = await fill(kim, 61);
      const third = (n: number) => rows.filter((_, i) => i % 3 === n).map((r) => r.id);
      for (const [n, cohort_id] of [mine, other].entries()) {
        const where = { id: { in: third(n) } };
        await prisma.communityEvent.updateMany({ where, data: { cohort_id } });
      }
      const listed = (await walk(ann, kim.ws)).flatMap((p) => p.events.map((e) => e.id));
      expect(listed.sort()).toEqual([...third(0), ...third(2)].sort());
    });

    it('a plain date means earlier; one that cannot be read is refused by name', async () => {
      const kim = await community();
      const soon = await eventIn(kim, { starts_at: inHours(5) });
      const past = await eventIn(kim, { starts_at: inHours(-5) });
      const ids = async (before: string) =>
        (await list(kim.coach, kim.ws, before)).body.events.map((e: { id: string }) => e.id);
      expect(await ids(inHours(0).toISOString())).toEqual([past.id]);
      expect(await ids(soon.starts_at.toISOString())).toEqual([past.id]);
      expect(await ids('2099-01-01')).toEqual([soon.id, past.id]);
      const day = '2026-07-05T17:00:00.000Z';
      for (const bad of ['', 'yesterday', '1', '2026-13-40', `${day}_7`, `_${past.id}`]) {
        const res = await list(kim.coach, kim.ws, bad);
        expect(res).toMatchObject(refusal(400, 'community.event.invalid_before'));
      }
    });
  });

  describe('one key, one event', () => {
    const draft = {
      title: 'Members night',
      description: 'Bring a friend',
      starts_at: '2027-03-01T18:00:00.000Z',
      ends_at: '2027-03-01T19:00:00.000Z',
      live_url: 'https://zoom.us/j/123',
    };
    const create = (who: string, ws: string, key?: string, other: object = {}) =>
      call(who, 'POST', `workspaces/${ws}/events`, { ...draft, ...other }, key);
    const count = (ws: string) => prisma.communityEvent.count({ where: { workspace_id: ws } });
    const born = [['community.event.created', 'scheduled', 'scheduled']];

    it('five taps at the same moment and one later: one row, one answer, told once', async () => {
      const kim = await community();
      const key = randomUUID();
      const taps = await Promise.all([1, 2, 3, 4, 5].map(() => create(kim.coach, kim.ws, key)));
      expect(taps[0].status).toBe(201);
      for (const tap of taps) expect(tap).toEqual(taps[0]);
      const { id } = taps[0].body.event;
      // After a lost answer the key may come back when the event is live: it is that event, as it stands.
      await prisma.communityEvent.update({ where: { id }, data: { state: 'live' } });
      const later = await create(kim.coach, kim.ws, key.toUpperCase());
      expect(later).toMatchObject({ status: 201, body: { event: { id, state: 'live' } } });
      expect(await count(kim.ws)).toBe(1);
      expect(told(id)).toEqual(born);
    });

    it('the key with another body: 409 for every field, nothing written, nothing told', async () => {
      const kim = await community();
      const key = randomUUID();
      const { id } = (await create(kim.coach, kim.ws, key)).body.event;
      const others = [
        { title: 'Members day' },
        { description: undefined },
        { starts_at: '2027-03-01T18:30:00.000Z' },
        { ends_at: '2027-03-01T20:00:00.000Z' },
        { ends_at: undefined },
        { live_url: 'https://zoom.us/j/456' },
        { cohort_id: await space(kim.ws) },
      ];
      for (const other of others) {
        // The answer posts give: src/community/messages/message-idempotency.ts.
        expect(await create(kim.coach, kim.ws, key, other)).toMatchObject(
          refusal(409, 'community.message.idempotency_key_reused'),
        );
      }
      expect(await count(kim.ws)).toBe(1);
      expect(told(id)).toEqual(born);
    });

    it('a key that is no UUID: 400; a blank one or none: an event each time', async () => {
      const kim = await community();
      expect(await create(kim.coach, kim.ws, 'tap-2')).toMatchObject(
        refusal(400, 'community.message.idempotency_key_invalid'),
      );
      expect(await count(kim.ws)).toBe(0);
      for (const key of [undefined, undefined, '']) await create(kim.coach, kim.ws, key);
      expect(await count(kim.ws)).toBe(3);
    });

    it("a new form, Lee's key and another community are other events", async () => {
      const [kim, lee, owner] = [await community(), await community(), await person('owner')];
      const key = randomUUID();
      const made = [
        await create(kim.coach, kim.ws, key),
        await create(kim.coach, kim.ws, randomUUID()),
        await create(lee.coach, lee.ws, key),
        await create(owner, kim.ws, key),
        await create(owner, lee.ws, key),
      ];
      expect(new Set(made.map((r) => r.body.event.id)).size).toBe(5);
      expect([await count(kim.ws), await count(lee.ws)]).toEqual([3, 2]);
      const inside = await create(lee.coach, kim.ws, key);
      expect(inside).toMatchObject(refusal(404, 'community.event.not_found'));
    });
  });

  it.each(['the whole community', 'one space'])(
    'Ann saves progress in a challenge of %s: it is there after the page is opened again',
    async (scope) => {
      const kim = await community();
      const morning = await space(kim.ws);
      const ann = await client(kim, morning);
      const cohort_id = scope === 'one space' ? morning : null;
      const place = { workspace_id: kim.ws, cohort_id, created_by_id: kim.coach };
      const { id } = await prisma.communityChallenge.create({
        data: { ...place, title: '10,000 steps', status: 'active', target_value: 10_000 },
      });
      const page = `challenges/${id}`;
      expect((await call(ann, 'POST', `${page}/join`)).status).toBe(201);
      for (const progress_value of [5000, 12_000, 12_500]) {
        const saved = await call(ann, 'PUT', `${page}/progress`, { progress_value });
        expect(saved.status).toBe(200);
        const { participation } = (await call(ann, 'GET', page)).body;
        expect(participation).toMatchObject({ progress_value, completed: progress_value > 9999 });
      }
    },
  );
});
