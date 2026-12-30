/**
 * CHALLENGE-LIFE-BE: a challenge begins, ends and is over: the coach's End, the minute job, what is taken before the
 * start and after the end, what may still change, the coach's three numbers and board, and a yes that ends when a
 * client leaves the coach. Real routes and SQL against Postgres with every migration (CI: community-live-tests).
 */
import { randomUUID } from 'node:crypto';
import {
  CanActivate,
  ExecutionContext,
  INestApplication,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { JwtAuthGuard } from '../../../src/auth/auth.guard';
import { RolesGuard } from '../../../src/auth/roles.guard';
import { CommunityAccessService } from '../../../src/community/community-access.service';
import { CommunityChallengesController } from '../../../src/community/challenges/community-challenges.controller';
import { CommunityChallengesRepository } from '../../../src/community/challenges/community-challenges.repository';
import { CommunityChallengesScheduler } from '../../../src/community/challenges/community-challenges.scheduler';
import { CommunityChallengesService } from '../../../src/community/challenges/community-challenges.service';
import { CommunityModerationService } from '../../../src/community/moderation/community-moderation.service';
import { CommunityCohortWriteController } from '../../../src/community/cohorts/community-cohort-write.controller';
import { CommunityCohortWriteRepository } from '../../../src/community/cohorts/community-cohort-write.repository';
import { CommunityCohortWriteService } from '../../../src/community/cohorts/community-cohort-write.service';
import { CommunityNotificationsService } from '../../../src/community/notifications/community-notifications.service';
import { CommunityRealtimeService } from '../../../src/community/realtime/community-realtime.service';
import { CommunitySafetyService } from '../../../src/community/safety/community-safety.service';
import { PrismaService } from '../../../src/prisma.service';
import { liveDbUrl } from '../_support/community-db';
import { insertLiveUsers } from '../_support/community-live-seed';
import { stub } from '../safety/crisis-text-world';

const describeLive = liveDbUrl() ? describe : describe.skip;

if (!liveDbUrl()) {
  // eslint-disable-next-line no-console
  console.warn('[community-challenges-life] COMMUNITY_TEST_DATABASE_URL not set - skipped.');
}

const H_USER = 'x-test-user-id';
const VIEW = { 'x-client-challenge-view': '2' };
const HOUR = 60 * 60 * 1000;
const hours = (n: number) => new Date(Date.now() + n * HOUR);
const code = (why: string) => ({ code: `community.challenge.${why}` });

describeLive('a challenge begins, ends and is over (live DB)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let baseUrl: string;
  let queries = 0;
  const push = jest.fn();

  // Sam coaches Kim, Maya, Ana, Ben and Cy; Ola helps Sam in the space; Olga coaches Stan.
  const [sam, kim, maya, ana, ben, cy, ola] = Array.from({ length: 7 }, () => randomUUID());
  const [olga, stan] = [randomUUID(), randomUUID()];
  const people = [sam, kim, maya, ana, ben, cy, ola, olga, stan];
  let ws: string;
  let space: string;

  class HeaderAuthGuard implements CanActivate {
    async canActivate(ctx: ExecutionContext): Promise<boolean> {
      const req = ctx.switchToHttp().getRequest();
      const user = await prisma.user.findUnique({ where: { id: req.headers[H_USER] ?? '' } });
      if (!user) throw new UnauthorizedException();
      req.user = user;
      return true;
    }
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = liveDbUrl() ?? '';
    process.env.FEATURE_COMMUNITY_API = 'true';
    delete process.env.FEATURE_COMMUNITY_API_ALLOWLIST;

    prisma = new PrismaService({ log: [{ emit: 'event', level: 'query' }] });
    await prisma.$connect();
    stub<{ $on: (e: string, f: () => void) => void }>(prisma).$on('query', () => (queries += 1));
    const moduleRef = await Test.createTestingModule({
      controllers: [CommunityChallengesController, CommunityCohortWriteController],
      providers: [
        CommunityCohortWriteService,
        CommunityCohortWriteRepository,
        CommunityChallengesService,
        CommunityChallengesRepository,
        CommunityChallengesScheduler,
        CommunityAccessService,
        CommunitySafetyService,
        RolesGuard,
        { provide: PrismaService, useValue: prisma },
        { provide: CommunityModerationService, useValue: {} },
        { provide: CommunityRealtimeService, useValue: { broadcastCommunityEvent: jest.fn() } },
        { provide: CommunityNotificationsService, useValue: { sendCommunityPush: push } },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalGuards(new HeaderAuthGuard());
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();

    await insertLiveUsers(prisma, [
      [sam, 'coach', 'Sam Harlow', null],
      ...[kim, maya, ana, ben, cy].map((id, i): [string, 'student', string, string] => [
        id,
        'student',
        `${['Kim', 'Maya', 'Ana', 'Ben', 'Cy'][i]} Ostrom`,
        sam,
      ]),
      [ola, 'coach', 'Ola Brandt', null],
      [olga, 'coach', 'Olga Prieto', null],
      [stan, 'student', 'Stan Okafor', olga],
    ]);
    ws = (
      await prisma.communityWorkspace.create({
        data: { coach_id: sam, name: 'WS', slug: `ws-${randomUUID().slice(0, 8)}` },
      })
    ).id;
    space = (
      await prisma.communityCohort.create({
        data: { workspace_id: ws, name: 'Spring group', visibility: 'members', status: 'active' },
      })
    ).id;
    const member = (user_id: string, role: 'student' | 'assistant' = 'student') => ({
      workspace_id: ws,
      cohort_id: space,
      user_id,
      role,
      status: 'active' as const,
    });
    await prisma.communityMembership.createMany({
      data: [
        ...[kim, maya, ana, ben].map((id) => member(id)),
        member(ola, 'assistant'),
        member(sam),
      ],
    });
  });

  afterAll(async () => {
    await prisma.communityWorkspace.deleteMany({ where: { coach_id: sam } });
    await prisma.user.deleteMany({ where: { id: { in: people }, coach_id: { not: null } } });
    await prisma.user.deleteMany({ where: { id: { in: people } } });
    await app.close();
    await prisma.$disconnect();
  });

  beforeEach(() => {
    process.env.FEATURE_COMMUNITY_CHALLENGES = 'true';
    push.mockClear();
  });

  afterEach(async () => {
    await prisma.communityWorkspaceBan.deleteMany({ where: { workspace_id: ws } });
    await prisma.communitySpaceRead.deleteMany({ where: { cohort_id: space } });
    await prisma.user.updateMany({ where: { id: { in: [ana, ben] } }, data: { coach_id: sam } });
    await prisma.communityMessage.deleteMany({ where: { workspace_id: ws } });
    await prisma.communityChallenge.deleteMany({ where: { workspace_id: ws } });
  });

  /** One more space of Sam's, with a row for each of these people. */
  async function group(
    visibility: 'members' | 'public' | 'clients',
    rows: string[],
  ): Promise<string> {
    const { id } = await prisma.communityCohort.create({
      data: { workspace_id: ws, name: 'Another group', visibility, status: 'active' },
    });
    await prisma.communityMembership.createMany({
      data: rows.map((user_id) => ({ workspace_id: ws, cohort_id: id, user_id })),
    });
    return id;
  }

  /** A challenge of 12 sessions in the space, a day old, joined as told: person -> sessions so far. */
  async function challenge(
    joined: Record<string, number> = {},
    over: {
      cohort_id?: string | null;
      starts_at?: Date | null;
      ends_at?: Date | null;
      leaderboard_enabled?: boolean;
      status?: 'completed';
      unit?: null;
      metric_key?: null;
    } = {},
  ): Promise<string> {
    const { id } = await prisma.communityChallenge.create({
      data: {
        workspace_id: ws,
        cohort_id: space,
        created_by_id: sam,
        title: '12 sessions',
        status: 'active',
        starts_at: hours(-48),
        created_at: hours(-48),
        metric_key: 'sessions',
        unit: 'sessions',
        target_value: 12,
        leaderboard_enabled: true,
        ...over,
        participants: {
          create: Object.entries(joined).map(([user_id, n]) => ({
            workspace_id: ws,
            user_id,
            progress_value: n,
            completed_at: n >= 12 ? hours(-1) : null,
            last_logged_at: hours(-1),
          })),
        },
      },
    });
    return id;
  }

  async function ask(
    who: string,
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    body?: object,
    headers: Record<string, string> = {},
  ) {
    const res = await fetch(`${baseUrl}/community/${path}`, {
      method,
      headers: { [H_USER]: who, 'content-type': 'application/json', ...headers },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json() };
  }
  const one = (who: string, id: string, headers = {}) =>
    ask(who, 'GET', `challenges/${id}`, undefined, headers);
  const list = (who: string, query = '') =>
    ask(who, 'GET', `workspaces/${ws}/challenges${query}`, undefined, VIEW);
  const board = (who: string, id: string, headers: Record<string, string> = VIEW) =>
    ask(who, 'GET', `challenges/${id}/leaderboard`, undefined, headers);
  const join = (who: string, id: string) => ask(who, 'POST', `challenges/${id}/join`);
  const end = (who: string, id: string) => ask(who, 'POST', `challenges/${id}/end`);
  const change = (id: string, body: object) => ask(sam, 'PATCH', `challenges/${id}`, body);
  const log = (who: string, id: string, progress_value: number) =>
    ask(who, 'PUT', `challenges/${id}/progress`, { progress_value });
  const share = (who: string, id: string, opted_in = true) =>
    ask(who, 'PUT', `challenges/${id}/leaderboard-opt-in`, { opted_in });
  const row = (id: string) => prisma.communityChallenge.findUniqueOrThrow({ where: { id } });
  const tick = (now?: Date) => app.get(CommunityChallengesScheduler).runOnce(now);

  describe('the end', () => {
    it('the coach ends it: it stays on the list with every result, and a second tap answers the same', async () => {
      const id = await challenge({ [kim]: 7 }, { ends_at: hours(72) });

      const first = await end(sam, id);
      const again = await end(sam, id);

      expect(first).toMatchObject({ status: 201, body: { challenge: { status: 'completed' } } });
      expect(Math.abs(Date.parse(first.body.challenge.ends_at) - Date.now())).toBeLessThan(60_000);
      expect(again).toEqual(first);
      const kims = (await list(kim, '?status=completed')).body.challenges;
      expect(kims).toHaveLength(1);
      expect(kims[0]).toMatchObject({
        id,
        status: 'completed',
        archived: false,
        my_participation: { progress_value: 7, target_value: 12, completed: false },
      });
      expect((await list(kim, '?status=active')).body.challenges).toHaveLength(0);
      expect((await one(kim, id)).status).toBe(200);
    });

    it('one without a last day ends today; one that is over keeps its last day', async () => {
      const openEnded = await challenge();
      expect((await end(sam, openEnded)).body.challenge.ends_at).not.toBeNull();

      const last = hours(-2);
      const over = await challenge({}, { ends_at: last });
      expect((await end(sam, over)).body.challenge).toMatchObject({
        status: 'completed',
        ends_at: last.toISOString(),
      });
    });

    it('not before the first day, not by a client, and another coach does not find it', async () => {
      const id = await challenge({}, { starts_at: hours(24), ends_at: hours(48) });
      expect(await end(sam, id)).toMatchObject({ status: 409, body: code('not_started') });
      expect((await row(id)).status).toBe('active');

      const running = await challenge();
      expect((await end(kim, running)).status).toBe(403);
      expect((await end(ola, running)).status).toBe(403);
      expect(await end(olga, running)).toMatchObject({ status: 404, body: code('not_found') });
      expect((await row(running)).status).toBe('active');
    });

    it('the minute job closes what is due, once with two jobs at the same moment', async () => {
      const due = await challenge({}, { ends_at: hours(-0.01) });
      const old = await challenge({}, { ends_at: hours(-24 * 60), starts_at: hours(-24 * 90) });
      const later = await challenge({}, { ends_at: hours(1) });
      const openEnded = await challenge();
      const taken = await challenge({}, { ends_at: hours(-1) });
      await ask(sam, 'POST', `challenges/${taken}/archive`);

      const closed = await Promise.all([tick(), tick()]);

      expect(closed[0] + closed[1]).toBe(2);
      expect(await tick()).toBe(0);
      const status = async (id: string) => (await row(id)).status;
      expect([await status(due), await status(old)]).toEqual(['completed', 'completed']);
      expect([await status(later), await status(openEnded)]).toEqual(['active', 'active']);
      expect(await status(taken)).toBe('archived');
      expect(push).not.toHaveBeenCalled();
    });

    it('with the switch off nothing changes state', async () => {
      const id = await challenge({}, { ends_at: hours(-1) });
      process.env.FEATURE_COMMUNITY_CHALLENGES = 'false';
      expect(await tick()).toBe(0);
      expect((await end(sam, id)).status).toBe(503);
      expect((await row(id)).status).toBe('active');
    });
  });

  describe('the clock', () => {
    it('after the end nobody new joins, also before the job came by; who joined still reads as joined', async () => {
      const id = await challenge({ [maya]: 3 }, { ends_at: hours(-0.01) });
      expect(await join(kim, id)).toMatchObject({ status: 409, body: code('ended') });
      expect((await join(maya, id)).body.participation.progress_value).toBe(3);

      // Ended on a server whose clock is a little ahead: over here too.
      const ahead = await challenge({}, { status: 'completed', ends_at: hours(0.01) });
      expect(await join(kim, ahead)).toMatchObject({ status: 409, body: code('ended') });

      const ended = await challenge();
      await end(sam, ended);
      expect(await join(kim, ended)).toMatchObject({ status: 409, body: code('ended') });
      expect(await prisma.communityChallengeParticipation.count({ where: { user_id: kim } })).toBe(
        0,
      );
    });

    it('a log lands for a day after the end, then no more', async () => {
      const id = await challenge({ [kim]: 7 }, { ends_at: hours(-23) });
      await tick();
      expect((await log(kim, id, 8)).body.participation.progress_value).toBe(8);

      const over = await challenge({ [kim]: 7 }, { ends_at: hours(-25) });
      expect(await log(kim, over, 8)).toMatchObject({ status: 409, body: code('ended') });
      expect((await one(kim, over)).body.participation.progress_value).toBe(7);
      // Sharing the place on the board can still change.
      expect((await share(kim, over)).body.participation.leaderboard_opted_in).toBe(true);
    });

    it('before the start people join, and a log waits for the first day', async () => {
      const id = await challenge({}, { starts_at: hours(1), ends_at: hours(48) });
      expect((await join(kim, id)).status).toBe(201);
      expect(await log(kim, id, 1)).toMatchObject({ status: 409, body: code('not_started') });
    });
  });

  describe('a change', () => {
    it('is refused once it is over, and a last day in the past is not an end', async () => {
      const id = await challenge({}, { ends_at: hours(24) });
      expect(await change(id, { ends_at: hours(-1).toISOString() })).toMatchObject({
        status: 400,
        body: code('invalid_window'),
      });
      expect((await change(id, { ends_at: hours(48).toISOString(), title: 'New' })).status).toBe(
        200,
      );

      await end(sam, id);
      expect(await change(id, { title: 'Newer' })).toMatchObject({
        status: 409,
        body: code('ended'),
      });
      const due = await challenge({}, { ends_at: hours(-0.01) });
      expect(await change(due, { ends_at: hours(24).toISOString() })).toMatchObject({
        status: 409,
        body: code('ended'),
      });
      expect((await row(id)).title).toBe('New');
    });

    it('the unit stays once somebody has joined; the goal, the name and the days do not', async () => {
      const id = await challenge();
      expect(
        (await change(id, { unit: 'steps', metric_key: 'steps' })).body.challenge,
      ).toMatchObject({
        unit: 'steps',
        metric_key: 'steps',
      });
      await join(kim, id);
      for (const body of [
        { unit: 'miles' },
        { metric_key: 'miles' },
        { unit: 'miles', title: 'X' },
      ]) {
        expect(await change(id, body)).toMatchObject({ status: 409, body: code('unit_fixed') });
      }
      expect(await row(id)).toMatchObject({ unit: 'steps', title: '12 sessions' });
      const same = {
        unit: 'steps',
        target_value: 10,
        title: 'Ten',
        ends_at: hours(48).toISOString(),
      };
      expect((await change(id, same)).body.challenge).toMatchObject({
        title: 'Ten',
        target_value: 10,
      });
    });

    it('no unit is another unit too; a change without anything in it changes nothing', async () => {
      const id = await challenge();
      expect((await change(id, {})).body.challenge).toMatchObject({ unit: 'sessions' });
      const none = { unit: null, metric_key: null };
      expect((await change(id, none)).body.challenge).toMatchObject(none);
      const own = { unit: 'sessions', metric_key: 'sessions' };
      expect((await change(id, own)).body.challenge).toMatchObject(own);

      await join(kim, id);
      for (const body of [{ unit: null }, { metric_key: null }, { ...none, title: 'X' }]) {
        expect(await change(id, body)).toMatchObject({ status: 409, body: code('unit_fixed') });
      }
      expect(await change(id, {})).toMatchObject({ status: 200, body: { challenge: own } });
      expect(await row(id)).toMatchObject({ ...own, title: '12 sessions' });

      // One that never had a unit keeps none, and saying so again is no change.
      const bare = await challenge({ [kim]: 1 }, { unit: null, metric_key: null });
      expect((await change(bare, { ...none, title: 'Y' })).status).toBe(200);
      expect(await change(bare, own)).toMatchObject({ status: 409, body: code('unit_fixed') });
      await end(sam, bare);
      expect(await change(bare, {})).toMatchObject({ status: 409, body: code('ended') });
    });

    it('the write itself asks: a first join or the end in the same moment wins over it', async () => {
      const repo = app.get(CommunityChallengesRepository);
      const id = await challenge({ [kim]: 1 });
      expect(await repo.updateRunning(id, { unit: 'miles' }, true)).toBeNull();
      await end(sam, id);
      expect(await repo.updateRunning(id, { title: 'Late' }, false)).toBeNull();
      expect(await row(id)).toMatchObject({ unit: 'sessions', title: '12 sessions' });
    });

    it('a goal lowered to a total somebody has: they are finished at once, and told once', async () => {
      const id = await challenge({ [kim]: 7, [maya]: 3, [ana]: 9, [ben]: 12 });
      await prisma.communityWorkspaceBan.create({ data: { workspace_id: ws, user_id: ana } });

      await change(id, { target_value: 7 });

      expect((await one(kim, id)).body.participation.completed).toBe(true);
      expect((await one(maya, id)).body.participation.completed).toBe(false);
      expect(push.mock.calls.map(([p]) => [p.recipientId, p.targetId])).toEqual([[kim, id]]);
      await log(kim, id, 8);
      await change(id, { target_value: 6 });
      // Maya left the space: out of the counts, so nothing is finished there either.
      const gone = { cohort_id: space, user_id: maya, left_at: new Date() };
      await prisma.communitySpaceRead.create({ data: gone });
      await change(id, { target_value: 3 });
      expect(push).toHaveBeenCalledTimes(1);
    });
  });

  describe('the coach', () => {
    it('reads how many joined, finished and may join: nobody who left or is banned, no coach or helper', async () => {
      const id = await challenge({
        [kim]: 12,
        [maya]: 3,
        [ana]: 12,
        [ben]: 12,
        [ola]: 12,
        [sam]: 12,
      });
      const hall = await challenge({ [kim]: 1, [ola]: 1 }, { cohort_id: null });
      const crowd = async (who: string, challengeId: string) => {
        const { body } = await one(who, challengeId, VIEW);
        const row = (await list(who)).body.challenges.find(
          (c: { id: string }) => c.id === challengeId,
        );
        const three = ({
          joined_count,
          finished_count,
          can_join_count,
        }: Record<string, number>) => [joined_count, finished_count, can_join_count];
        expect(three(row)).toEqual(three(body.challenge));
        return three(row);
      };
      expect(await crowd(sam, id)).toEqual([4, 3, 4]); // Kim, Maya, Ana, Ben; Cy is not in the space
      expect(await crowd(sam, hall)).toEqual([1, 0, 4]);

      await prisma.communityWorkspaceBan.create({ data: { workspace_id: ws, user_id: ana } });
      await prisma.communitySpaceRead.create({
        data: { cohort_id: space, user_id: ben, left_at: new Date() },
      });
      expect(await crowd(sam, id)).toEqual([2, 1, 2]);

      // The same people as the board and its number (takesPart): a closed account is out.
      const closed = (deleted_at: Date | null) =>
        prisma.user.update({ where: { id: maya }, data: { deleted_at } });
      try {
        await closed(new Date());
        expect(await crowd(sam, id)).toEqual([1, 1, 1]);
      } finally {
        await closed(null);
      }

      // A space the coach archived keeps the people it had: Kim and Maya; Ana is banned, Ben was taken out before.
      const past = await group('members', [kim, maya, ana, ben]);
      try {
        const old = await challenge({ [kim]: 12, [maya]: 3, [ben]: 12 }, { cohort_id: past });
        expect(await crowd(sam, old)).toEqual([3, 2, 3]);
        await prisma.communityMembership.updateMany({
          where: { cohort_id: past, user_id: ben },
          data: { status: 'removed', removed_at: hours(-1) },
        });
        expect(await crowd(sam, old)).toEqual([2, 1, 2]);
        expect((await ask(sam, 'DELETE', `cohorts/${past}`)).status).toBe(200);
        expect(await crowd(sam, old)).toEqual([2, 1, 2]);
      } finally {
        await prisma.communityCohort.delete({ where: { id: past } });
      }

      // Nobody else is told, and nobody without the header.
      for (const who of [kim, ola])
        expect(await crowd(who, id)).toEqual([undefined, undefined, undefined]);
      expect(JSON.stringify((await one(sam, id)).body)).not.toMatch(/_count/);
    });

    it('ten challenges take as many reads as one', async () => {
      const reads = async () => {
        const before = queries;
        await list(sam);
        return queries - before;
      };
      await challenge({ [kim]: 1 });
      const few = await reads();
      for (let i = 0; i < 9; i++) await challenge({ [kim]: i, [maya]: i });
      expect(await reads()).toBe(few);
    });

    it('the rule of who takes part is asked once for each person, however many spaces they are in', async () => {
      const id = await challenge({ [kim]: 7 });
      const more = Array.from({ length: 4 }, () => randomUUID());
      await prisma.communityCohort.createMany({
        data: more.map((id) => ({ id, workspace_id: ws, name: id, visibility: 'members' })),
      });
      await prisma.communityMembership.createMany({
        data: more.flatMap((cohort_id) =>
          [kim, maya, ana, ben].map((user_id) => ({ workspace_id: ws, cohort_id, user_id })),
        ),
      });
      try {
        const asked = await prisma.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`SET LOCAL track_functions = 'all'`);
          await new CommunityChallengesRepository(stub(tx)).crowds([id]);
          const [{ n }] = await tx.$queryRaw<{ n: number }[]>`
            SELECT max(calls)::int AS "n" FROM pg_stat_xact_user_functions WHERE funcname LIKE 'community_%'`;
          return n;
        });
        expect(asked).toBeLessThanOrEqual(7); // Sam, five clients and Ola
      } finally {
        await prisma.communityCohort.deleteMany({ where: { id: { in: more } } });
      }
    });

    it('reads the board of who said yes without standing on it; nobody else does', async () => {
      const id = await challenge({ [kim]: 7, [maya]: 11, [ana]: 2 });
      await share(kim, id);

      const { body } = await board(sam, id);

      expect(body).toMatchObject({ available: true, opted_in: false, sharing_count: 1 });
      expect(body.rows).toEqual([
        { user_id: kim, rank: 1, progress_value: 7, is_self: false, name: 'Kim', avatar_url: null },
      ]);
      // Without the header as before; a helper and a client who does not share: the number alone.
      expect((await board(sam, id, {})).body).toEqual({
        available: false,
        opted_in: false,
        rows: [],
        next_cursor: null,
      });
      for (const who of [maya, ola]) {
        expect((await board(who, id)).body).toMatchObject({
          available: false,
          rows: [],
          sharing_count: 1,
        });
      }
      expect((await board(olga, id)).status).toBe(404);

      const off = await challenge({ [kim]: 7 }, { leaderboard_enabled: false });
      await share(kim, off);
      expect((await board(sam, off)).body).toMatchObject({ available: false, rows: [] });
    });

    it('in a space open to all clients the coach reads full names on it, a client the first name of the others', async () => {
      const everyone = await group('clients', []);
      try {
        const id = await challenge({ [kim]: 7, [maya]: 11 }, { cohort_id: everyone });
        await share(kim, id);
        await share(maya, id);
        const names = async (who: string) =>
          (await board(who, id)).body.rows.map((r: { name: string }) => r.name);
        expect(await names(sam)).toEqual(['Maya Ostrom', 'Kim Ostrom']);
        expect(await names(kim)).toEqual(['Maya', 'Kim']);
      } finally {
        await prisma.communityCohort.delete({ where: { id: everyone } });
      }
    });
  });

  describe('joining and saying yes', () => {
    it('joining says whether I share; two taps at the same moment both answer as joined', async () => {
      const id = await challenge();
      const both = await Promise.all([join(kim, id), join(kim, id)]);
      expect(both.map((r) => [r.status, r.body.participation.leaderboard_opted_in])).toEqual([
        [201, false],
        [201, false],
      ]);
      const mine = { workspaceId: ws, challengeId: id, userId: kim };
      const repo = app.get(CommunityChallengesRepository);
      expect((await repo.createParticipation(mine)).user_id).toBe(kim); // the later of two taps
      await share(kim, id);
      expect((await join(kim, id)).body.participation.leaderboard_opted_in).toBe(true);
    });

    it('five taps on Share at once leave one yes', async () => {
      const id = await challenge({ [kim]: 7 });
      await Promise.all(Array.from({ length: 5 }, () => share(kim, id)));
      const yes = { plan_context_id: id, sender_id: kim, deleted_at: null };
      expect(await prisma.communityMessage.count({ where: yes })).toBe(1);
      await share(kim, id, false);
      expect(await prisma.communityMessage.count({ where: yes })).toBe(0);
    });

    it('a client who has another coach now keeps their yes, where the space still takes them', async () => {
      const everyone = await group('public', [kim, ana]);
      try {
        const id = await challenge({ [kim]: 7, [ana]: 9 }, { cohort_id: everyone });
        await share(kim, id);
        await share(ana, id);
        await prisma.user.update({ where: { id: ana }, data: { coach_id: olga } });

        for (const who of [kim, ana])
          expect((await board(who, id)).body).toMatchObject({
            opted_in: true,
            sharing_count: 2,
            rows: [{ user_id: ana, rank: 1 }, { user_id: kim }],
          });
        expect((await one(ana, id)).body.participation.leaderboard_opted_in).toBe(true);
        await share(ana, id); // again: still one yes
        const yes = { plan_context_id: id, sender_id: ana, deleted_at: null };
        expect(await prisma.communityMessage.count({ where: yes })).toBe(1);
      } finally {
        await prisma.communityCohort.delete({ where: { id: everyone } });
      }
    });

    it('in a public space nobody is asked again: not who comes back, not a visitor who becomes a client', async () => {
      const everyone = await group('public', [kim, ana, stan]);
      const coach = (who: string, coach_id: string) =>
        prisma.user.update({ where: { id: who }, data: { coach_id } });
      try {
        const id = await challenge({ [kim]: 7, [ana]: 9, [stan]: 5 }, { cohort_id: everyone });
        const closed = await challenge({ [ana]: 9 }); // in the space of chosen members
        for (const who of [kim, ana, stan]) await share(who, id);
        await share(ana, closed);
        const everybodyStands = async (who: string) => {
          expect((await board(who, id)).body).toMatchObject({
            opted_in: true,
            sharing_count: 3,
            rows: [
              { user_id: ana, rank: 1 },
              { user_id: kim, rank: 2 },
              { user_id: stan, rank: 3 },
            ],
          });
          expect((await one(who, id)).body.participation.leaderboard_opted_in).toBe(true);
        };
        await coach(ana, olga);
        for (const who of [kim, ana, stan]) await everybodyStands(who);
        await coach(ana, sam); // Ana is back; the visitor becomes Sam's client
        await coach(stan, sam);
        for (const who of [kim, ana, stan]) await everybodyStands(who);

        // The list tells the two apart: asked again in the one, never in the other.
        const marks = (await list(ana)).body.challenges.map(
          (c: { id: string; my_participation: { leaderboard_opted_in: boolean } }) => [
            c.id,
            c.my_participation.leaderboard_opted_in,
          ],
        );
        expect(new Map(marks)).toEqual(new Map([[id, true]]).set(closed, false));
        expect((await join(ana, id)).body.participation.leaderboard_opted_in).toBe(true);
        await share(ana, id); // again: still one yes
        const yes = { plan_context_id: id, sender_id: ana, deleted_at: null };
        expect(await prisma.communityMessage.count({ where: yes })).toBe(1);
      } finally {
        await coach(stan, olga);
        await prisma.communityCohort.delete({ where: { id: everyone } });
      }
    });

    it('a client who leaves the coach and comes back is asked again', async () => {
      const id = await challenge({ [kim]: 7, [ana]: 9 });
      await share(kim, id);
      await share(ana, id);
      expect((await board(kim, id)).body).toMatchObject({
        sharing_count: 2,
        rows: [{ user_id: ana }, {}],
      });

      await prisma.user.update({ where: { id: ana }, data: { coach_id: olga } });
      await prisma.user.update({ where: { id: ana }, data: { coach_id: sam } });

      const kims = (await board(kim, id)).body;
      expect(kims).toMatchObject({ sharing_count: 1, rows: [{ user_id: kim, rank: 1 }] });
      expect(kims.rows).toHaveLength(1);
      expect((await board(ana, id)).body).toMatchObject({ available: false, opted_in: false });
      expect((await one(ana, id)).body.participation.leaderboard_opted_in).toBe(false);
      expect((await join(ana, id)).body.participation.leaderboard_opted_in).toBe(false);
      const anas = (await list(ana)).body.challenges[0].my_participation;
      expect(anas).toMatchObject({ progress_value: 9, leaderboard_opted_in: false });

      await share(ana, id);
      expect((await board(kim, id)).body).toMatchObject({
        sharing_count: 2,
        rows: [{ user_id: ana }, {}],
      });
    });
  });
});
