/**
 * CHALLENGE-STAY-BE: who joined a challenge and then gets another coach keeps that challenge, and nothing else of the
 * community; and the coach takes a person out of a challenge and lets them back in. Real routes and SQL against
 * Postgres with every migration (CI: community-live-tests).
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
import type { CommunitySpaceVisibility, User } from '@prisma/client';
import { JwtAuthGuard } from '../../../src/auth/auth.guard';
import { RolesGuard } from '../../../src/auth/roles.guard';
import { CommunityAccessService } from '../../../src/community/community-access.service';
import { CommunityRepository } from '../../../src/community/community.repository';
import { CommunityCohortWriteRepository } from '../../../src/community/cohorts/community-cohort-write.repository';
import { spacesOpenTo } from '../../../src/community/community-space-access';
import { CommunityChallengesController } from '../../../src/community/challenges/community-challenges.controller';
import { CommunityChallengesRepository } from '../../../src/community/challenges/community-challenges.repository';
import { CommunityChallengesService } from '../../../src/community/challenges/community-challenges.service';
import { CommunityModerationService } from '../../../src/community/moderation/community-moderation.service';
import { CommunityNotificationsService } from '../../../src/community/notifications/community-notifications.service';
import { CommunityRealtimeService } from '../../../src/community/realtime/community-realtime.service';
import { CommunitySafetyService } from '../../../src/community/safety/community-safety.service';
import { PrismaService } from '../../../src/prisma.service';
import { liveDbUrl } from '../_support/community-db';
import { insertLiveUsers } from '../_support/community-live-seed';

const describeLive = liveDbUrl() ? describe : describe.skip;

if (!liveDbUrl()) {
  // eslint-disable-next-line no-console
  console.warn('[community-challenge-stay] COMMUNITY_TEST_DATABASE_URL not set - skipped.');
}

const H_USER = 'x-test-user-id';
const VIEW = { 'x-client-challenge-view': '2' };
const HOUR = 60 * 60 * 1000;
const hours = (n: number) => new Date(Date.now() + n * HOUR);

describeLive('who joined a challenge stays in it, until the coach takes them out (live DB)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let baseUrl: string;
  const push = jest.fn();
  const live = jest.fn();

  // Sam coaches Kim, Ana and Ben; Ola helps Sam. Olga coaches Stan. Olive runs the platform.
  const [sam, kim, ana, ben, ola] = Array.from({ length: 5 }, () => randomUUID());
  const [olga, stan, olive] = [randomUUID(), randomUUID(), randomUUID()];
  const people = [sam, kim, ana, ben, ola, olga, stan, olive];
  let ws: string;
  let olgas: string;
  let olgasSpace: string;

  class HeaderAuthGuard implements CanActivate {
    async canActivate(ctx: ExecutionContext): Promise<boolean> {
      const req = ctx.switchToHttp().getRequest();
      const user = await prisma.user.findUnique({ where: { id: req.headers[H_USER] ?? '' } });
      if (!user) throw new UnauthorizedException();
      req.user = user;
      return true;
    }
  }

  const workspaceOf = async (coach_id: string) =>
    (
      await prisma.communityWorkspace.create({
        data: { coach_id, name: 'WS', slug: `ws-${randomUUID().slice(0, 8)}` },
      })
    ).id;

  beforeAll(async () => {
    process.env.DATABASE_URL = liveDbUrl() ?? '';
    process.env.FEATURE_COMMUNITY_API = 'true';
    process.env.FEATURE_COMMUNITY_CHALLENGES = 'true';
    delete process.env.FEATURE_COMMUNITY_API_ALLOWLIST;

    prisma = new PrismaService();
    await prisma.$connect();
    const moduleRef = await Test.createTestingModule({
      controllers: [CommunityChallengesController],
      providers: [
        CommunityChallengesService,
        CommunityChallengesRepository,
        CommunityAccessService,
        CommunitySafetyService,
        RolesGuard,
        { provide: PrismaService, useValue: prisma },
        { provide: CommunityModerationService, useValue: { report: jest.fn() } },
        { provide: CommunityRealtimeService, useValue: { broadcastCommunityEvent: live } },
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
      [olga, 'coach', 'Olga Prieto', null],
      [ola, 'coach', 'Ola Brandt', null],
      [olive, 'owner', 'Olive Platt', null],
      [kim, 'student', 'Kim Ostrom', sam],
      [ana, 'student', 'Ana Lindqvist', sam],
      [ben, 'student', 'Ben Okafor', sam],
      [stan, 'student', 'Stan Marsh', olga],
    ]);
    ws = await workspaceOf(sam);
    olgas = await workspaceOf(olga);
    olgasSpace = await space('clients', [], olgas);
  });

  afterAll(async () => {
    await prisma.communityWorkspace.deleteMany({ where: { coach_id: { in: [sam, olga] } } });
    await prisma.user.deleteMany({ where: { id: { in: people }, coach_id: { not: null } } });
    await prisma.user.deleteMany({ where: { id: { in: people } } });
    await app.close();
    await prisma.$disconnect();
  });

  beforeEach(() => {
    push.mockClear();
    live.mockClear();
  });

  afterEach(async () => {
    await prisma.userBlock.deleteMany({ where: { blocker_id: { in: people } } });
    await prisma.communityWorkspaceBan.deleteMany({ where: { workspace_id: ws } });
    await prisma.user.updateMany({
      where: { id: { in: [kim, ana, ben] } },
      data: { coach_id: sam, deleted_at: null },
    });
    await prisma.user.update({ where: { id: sam }, data: { role: 'coach' } });
    await prisma.communityChallenge.deleteMany({ where: { workspace_id: { in: [ws, olgas] } } });
    await prisma.communityMessage.deleteMany({ where: { workspace_id: { in: [ws, olgas] } } });
    await prisma.communityCohort.deleteMany({ where: { workspace_id: ws } });
    await prisma.clientPurchase.deleteMany({ where: { coach_user_id: sam } });
    await prisma.coachPackage.deleteMany({ where: { coach_id: sam } });
  });

  async function space(
    visibility: CommunitySpaceVisibility,
    members: string[] = [],
    workspace_id = ws,
  ): Promise<string> {
    const { id } = await prisma.communityCohort.create({
      data: {
        workspace_id,
        name: `Group ${randomUUID().slice(0, 6)}`,
        visibility,
        status: 'active',
      },
    });
    await prisma.communityMembership.createMany({
      data: members.map((user_id) => ({
        workspace_id,
        cohort_id: id,
        user_id,
        role: user_id === ola ? ('assistant' as const) : ('student' as const),
        status: 'active' as const,
      })),
    });
    return id;
  }

  /** A challenge of 12 sessions that everybody named has joined and shares: person -> sessions so far. */
  async function challenge(
    cohort_id: string | null,
    joined: Record<string, number> = {},
    workspace_id = ws,
    created_at = hours(-48),
  ): Promise<string> {
    const names = Object.entries(joined);
    const { id } = await prisma.communityChallenge.create({
      data: {
        workspace_id,
        cohort_id,
        created_by_id: workspace_id === ws ? sam : olga,
        title: '12 sessions',
        status: 'active',
        starts_at: hours(-48),
        created_at,
        metric_key: 'sessions',
        unit: 'sessions',
        target_value: 12,
        leaderboard_enabled: true,
        participants: {
          create: names.map(([user_id, n]) => ({
            workspace_id,
            user_id,
            progress_value: n,
            completed_at: n >= 12 ? hours(-1) : null,
            last_logged_at: hours(-1),
          })),
        },
      },
    });
    for (const [who] of names) expect((await share(who, id)).status).toBe(200);
    return id;
  }

  const newCoach = (who: string, coach_id: string | null) =>
    prisma.user.update({ where: { id: who }, data: { coach_id } });

  async function ask(
    who: string,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    body?: object,
    headers: Record<string, string> = VIEW,
  ) {
    const res = await fetch(`${baseUrl}/community/${path}`, {
      method,
      headers: { [H_USER]: who, 'content-type': 'application/json', ...headers },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json() };
  }
  const one = (who: string, id: string) => ask(who, 'GET', `challenges/${id}`);
  const mine = (who: string, query = '') => ask(who, 'GET', `challenges${query}`);
  const board = (who: string, id: string) => ask(who, 'GET', `challenges/${id}/leaderboard`);
  const log = (who: string, id: string, progress_value: number) =>
    ask(who, 'PUT', `challenges/${id}/progress`, { progress_value });
  const share = (who: string, id: string, opted_in = true) =>
    ask(who, 'PUT', `challenges/${id}/leaderboard-opt-in`, { opted_in });
  const takeOut = (who: string, id: string, whom: string) =>
    ask(who, 'DELETE', `challenges/${id}/participants/${whom}`);
  const letBack = (who: string, id: string, whom: string) =>
    ask(who, 'POST', `challenges/${id}/participants/${whom}/restore`);
  const names = (answer: { body: { rows: { name: string }[] } }) =>
    answer.body.rows.map((r) => r.name.split(' ')[0]);
  const idsIn = (answer: { body: { challenges: { id: string }[] } }) =>
    answer.body.challenges.map((c) => c.id);
  /** Joined, finished, may join, taken out: the coach's numbers. */
  const numbers = async (id: string) => {
    const c = (await one(sam, id)).body.challenge;
    return [c.joined_count, c.finished_count, c.can_join_count, c.taken_out_count];
  };
  const NOWHERE = async () => (await one(kim, randomUUID())).body;

  /** A package of Sam's that opens a space, bought by these people. */
  async function packageFor(cohort_id: string, buyers: string[]): Promise<void> {
    const { id: package_id } = await prisma.coachPackage.create({
      data: { coach_id: sam, name: 'Coaching', amount_cents: 15_000 },
    });
    await prisma.communityCohortPackage.create({ data: { cohort_id, package_id } });
    await prisma.clientPurchase.createMany({
      data: buyers.map((client_user_id) => ({
        client_user_id,
        coach_user_id: sam,
        package_id,
        amount_cents: 15_000,
        billing_type: 'recurring',
        status: 'active',
        entitlement_active: true,
        stripe_checkout_session_id: `session-${client_user_id}`,
        idempotency_key: `idem-${client_user_id}`,
      })),
    });
  }
  const anasPlan = (data: object) =>
    prisma.clientPurchase.updateMany({ where: { client_user_id: ana }, data });

  describe('another coach', () => {
    let spaceNow: string;
    /** The place of a challenge, by its kind, with Kim, Ana and Ben in it. */
    const place = async (kind: string): Promise<string | null> => {
      if (kind === 'whole community') {
        await space('clients');
        return null;
      }
      const cohort = await space(
        kind as CommunitySpaceVisibility,
        kind === 'members' ? [kim, ana, ben] : [],
      );
      if (kind === 'package') await packageFor(cohort, [kim, ana, ben]);
      return cohort;
    };

    it.each<[string, string, () => string | null]>([
      ['whole community', 'another coach', () => olga],
      ['whole community', 'no coach', () => null],
      ['clients', 'another coach', () => olga],
      ['clients', 'no coach', () => null],
      ['members', 'another coach', () => olga],
      ['package', 'another coach', () => olga],
    ])(
      'a challenge of a %s place: who joined and has %s now finishes it',
      async (kind, _now, to) => {
        const cohort = await place(kind);
        const id = await challenge(cohort, { [kim]: 7, [ana]: 9 });
        const before = await numbers(id);
        expect(before).toEqual([2, 0, 3, 0]);

        await newCoach(ana, to());

        expect((await one(ana, id)).body.participation).toMatchObject({
          progress_value: 9,
          leaderboard_opted_in: true,
        });
        expect(names(await board(ana, id))).toEqual(['Ana', 'Kim']);
        expect(names(await board(kim, id))).toEqual(['Ana', 'Kim']);
        expect(names(await board(sam, id))).toEqual(['Ana', 'Kim']);
        expect(await numbers(id)).toEqual(before);
        expect((await one(kim, id)).body.challenge.sharing_count).toBe(2);

        // Logs to the end, stops sharing and shares again; joining a second time answers as joined.
        expect((await log(ana, id, 12)).body.participation).toMatchObject({ completed: true });
        expect(await numbers(id)).toEqual([2, 1, 3, 0]);
        expect((await share(ana, id, false)).status).toBe(200);
        expect(names(await board(kim, id))).toEqual(['Kim']);
        expect((await share(ana, id)).status).toBe(200);
        expect((await ask(ana, 'POST', `challenges/${id}/join`)).status).toBe(201);

        // And reads the result when it is over.
        expect((await ask(sam, 'POST', `challenges/${id}/end`)).status).toBe(201);
        expect((await one(ana, id)).body.challenge.status).toBe('completed');
        expect(names(await board(ana, id))).toEqual(['Ana', 'Kim']);
        expect(idsIn(await mine(ana))).toEqual([id]);
      },
    );

    it('nothing else of that community opens: not its spaces, nor its challenges, nor what people write there', async () => {
      const chat = await space('clients');
      const id = await challenge(chat, { [kim]: 7, [ana]: 9 });
      const other = await challenge(chat, { [kim]: 1 });
      const words = { body: 'Go Ana' };
      expect((await ask(kim, 'POST', `challenges/${id}/comments`, words)).status).toBe(201);
      await newCoach(ana, olga);
      const [access, her] = [
        app.get(CommunityAccessService),
        await prisma.user.findUniqueOrThrow({ where: { id: ana } }),
      ];

      expect((await one(ana, id)).status).toBe(200);
      // Chat, posts, wins, events, the list of members and the live channel all ask these four.
      const cohort = await prisma.communityCohort.findUniqueOrThrow({ where: { id: chat } });
      expect(await access.canAccessCohort(cohort, her)).toBe(false);
      expect(await access.canAccessWorkspace(ws, her)).toBe(false);
      expect(await access.listAccessibleCohortIds(ws, ana)).toEqual([]);
      expect((await spacesOpenTo(prisma, [[chat, ana]], false)).size).toBe(0);

      const shut: [Parameters<typeof ask>[1], string, object?][] = [
        ['GET', `workspaces/${ws}/challenges`],
        ['GET', `challenges/${other}`],
        ['GET', `challenges/${other}/leaderboard`],
        ['POST', `challenges/${other}/join`],
        ['PUT', `challenges/${other}/progress`, { progress_value: 3 }],
        ['GET', `challenges/${id}/comments`],
        ['POST', `challenges/${id}/comments`, words],
      ];
      for (const [method, path, body] of shut) {
        expect([path, (await ask(ana, method, path, body)).status]).toEqual([path, 404]);
      }
      // A live signal about her log goes to her alone.
      expect((await log(ana, id, 10)).status).toBe(200);
      expect(live.mock.calls.map(([to]) => to)).toEqual([{ people: [ana] }]);
      // The coach she has now reads nothing of it.
      expect((await one(olga, id)).status).toBe(404);
      expect((await board(olga, id)).status).toBe(404);
    });

    it.each<[string, string, () => Promise<unknown>]>([
      [
        'left the space',
        'clients',
        () =>
          prisma.communitySpaceRead.create({
            data: { user_id: ana, cohort_id: spaceNow, left_at: new Date() },
          }),
      ],
      [
        'was taken out of the space',
        'members',
        () =>
          prisma.communityMembership.updateMany({
            where: { user_id: ana, cohort_id: spaceNow },
            data: { status: 'removed', removed_at: new Date() },
          }),
      ],
      ['had a package that ran out', 'package', () => anasPlan({ access_expires_at: hours(-1) })],
      ['paid a package back', 'package', () => anasPlan({ entitlement_active: false })],
      [
        'is banned from the community',
        'clients',
        () => prisma.communityWorkspaceBan.create({ data: { workspace_id: ws, user_id: ana } }),
      ],
      [
        'is blocked by its coach',
        'clients',
        () => prisma.userBlock.create({ data: { blocker_id: sam, blocked_id: ana } }),
      ],
      [
        'closed the account',
        'clients',
        () => prisma.user.update({ where: { id: ana }, data: { deleted_at: new Date() } }),
      ],
    ])('who %s before the move is out', async (_why, kind, out) => {
      spaceNow = (await place(kind)) ?? '';
      const id = await challenge(spaceNow, { [kim]: 7, [ana]: 9 });
      await out();
      await newCoach(ana, olga);

      expect(names(await board(kim, id))).toEqual(['Kim']);
      expect((await one(kim, id)).body.challenge.sharing_count).toBe(1);
      expect(await numbers(id)).toEqual([1, 0, 2, 0]);
      expect(idsIn(await mine(ana))).toEqual([]);
      for (const answer of [await one(ana, id), await log(ana, id, 11), await share(ana, id)]) {
        expect(answer).toEqual({ status: 404, body: await NOWHERE() });
      }
    });

    it('the move itself ends the plan: who stays in a package space is still in when it has run out', async () => {
      const cohort = await place('package');
      const id = await challenge(cohort, { [kim]: 7, [ana]: 9 });
      await newCoach(ana, olga);
      const ended = { status: 'canceled', entitlement_active: false, canceled_at: hours(1) };
      await anasPlan(ended);

      expect((await log(ana, id, 10)).status).toBe(200);
      expect(names(await board(kim, id))).toEqual(['Ana', 'Kim']);

      // The same plan, had it ended before the move.
      await anasPlan({ canceled_at: hours(-1) });
      expect((await log(ana, id, 11)).status).toBe(404);
      expect(names(await board(kim, id))).toEqual(['Kim']);
    });

    it('who never joined finds nothing after the move', async () => {
      const id = await challenge(await space('clients'), { [kim]: 7 });
      expect((await one(ben, id)).status).toBe(200);
      await newCoach(ben, olga);
      for (const answer of [
        await one(ben, id),
        await board(ben, id),
        await ask(ben, 'POST', `challenges/${id}/join`),
      ]) {
        expect(answer).toEqual({ status: 404, body: await NOWHERE() });
      }
      expect(await numbers(id)).toEqual([1, 0, 2, 0]);
    });

    it('the coach archives the space: closed for them as for everybody, their result stays', async () => {
      const cohort = await space('members', [kim, ana]);
      const id = await challenge(cohort, { [kim]: 7, [ana]: 9 });
      await newCoach(ana, olga);
      await new CommunityCohortWriteRepository(prisma).archive(cohort);
      for (const who of [kim, ana]) {
        expect((await one(who, id)).status).toBe(404);
        expect((await log(who, id, 11)).status).toBe(404);
        expect(idsIn(await mine(who))).toEqual([]);
      }
      expect(names(await board(sam, id))).toEqual(['Ana', 'Kim']);
      expect((await numbers(id)).slice(0, 2)).toEqual([2, 0]);
    });

    it('who comes back to the first coach was in all the time: the yes still counts', async () => {
      const id = await challenge(await space('clients'), { [kim]: 7, [ana]: 9 });
      await newCoach(ana, olga);
      await newCoach(ana, sam);
      expect(names(await board(kim, id))).toEqual(['Ana', 'Kim']);
      expect((await one(ana, id)).body.participation.leaderboard_opted_in).toBe(true);
    });

    it('their list has both coaches, the newest first, a page at a time, with who set it', async () => {
      const chat = await space('clients');
      const old = await challenge(chat, { [ana]: 9 }, ws, hours(-72));
      const theirs = await challenge(olgasSpace, {}, olgas, hours(-48));
      const newer = await challenge(chat, { [ana]: 2, [kim]: 5 }, ws, hours(-24));
      await challenge(chat, { [kim]: 5 }, ws, hours(-12)); // never joined

      // Still with Sam: Sam's community only, joined or not.
      expect(idsIn(await mine(ana))).toHaveLength(3);
      await newCoach(ana, olga);

      const first = await mine(ana, '?limit=2');
      expect(idsIn(first)).toEqual([newer, theirs]);
      expect(idsIn(await mine(ana, `?limit=2&cursor=${first.body.next_cursor}`))).toEqual([old]);
      expect(
        first.body.challenges.map((c: { created_by: object; my_participation: object }) => [
          c.created_by,
          c.my_participation !== null,
        ]),
      ).toEqual([
        [{ first_name: 'Sam', is_coach: true }, true],
        [{ first_name: 'Olga', is_coach: true }, false],
      ]);
      expect(first.body.challenges[0].joined_count).toBeUndefined();

      // The phone's list of today asks for the community: with the new view it has them too, without it nothing changes.
      const here = `workspaces/${olgas}/challenges`;
      expect(idsIn(await ask(ana, 'GET', here))).toEqual([newer, theirs, old]);
      expect(idsIn(await ask(ana, 'GET', here, undefined, {}))).toEqual([theirs]);
      expect(idsIn(await ask(ana, 'GET', `${here}?cohort_id=${olgasSpace}`))).toEqual([theirs]);
      expect(idsIn(await ask(olga, 'GET', here))).toEqual([theirs]);
      expect(idsIn(await mine(stan))).toEqual([theirs]);

      // No coach at all: what they are in.
      await newCoach(ana, null);
      expect(idsIn(await mine(ana))).toEqual([newer, old]);
      expect(idsIn(await mine(ana, '?status=completed'))).toEqual([]);
    });
  });

  describe('the coach takes a person out', () => {
    let id: string;
    beforeEach(async () => {
      id = await challenge(await space('members', [kim, ana, ben, ola]), { [kim]: 7, [ana]: 9 });
    });
    const anasRow = () =>
      prisma.communityChallengeParticipation.findUniqueOrThrow({
        where: { challenge_id_user_id: { challenge_id: id, user_id: ana } },
      });

    it('out at once: off the board, the numbers and the lists, and it no longer opens', async () => {
      await prisma.communityChallenge.update({ where: { id }, data: { ends_at: hours(24) } });
      const today = async (who: string) =>
        (await new CommunityRepository(prisma).findTodayContent(ws, who, new Date())).challenge?.id;
      expect(await today(ana)).toBe(id);
      const answer = await takeOut(sam, id, ana);
      expect([await today(ana), await today(kim)]).toEqual([undefined, id]);
      expect(answer).toEqual({
        status: 200,
        body: { participant: { user_id: ana, removed_at: expect.any(String) } },
      });

      expect(names(await board(kim, id))).toEqual(['Kim']);
      expect((await one(kim, id)).body.challenge.sharing_count).toBe(1);
      expect(await numbers(id)).toEqual([1, 0, 2, 1]);
      expect(idsIn(await mine(ana))).toEqual([]);
      expect(idsIn(await ask(ana, 'GET', `workspaces/${ws}/challenges`))).toEqual([]);
      for (const shut of [
        await one(ana, id),
        await board(ana, id),
        await log(ana, id, 11),
        await share(ana, id),
        await ask(ana, 'GET', `challenges/${id}/comments`),
      ]) {
        expect(shut).toEqual({ status: 404, body: await NOWHERE() });
      }
      // Joining again is the coach's to give.
      expect(await ask(ana, 'POST', `challenges/${id}/join`)).toMatchObject({
        status: 409,
        body: { code: 'community.challenge.taken_out' },
      });
      // Who did it and when; the log is all there; nobody was told.
      expect(await anasRow()).toMatchObject({
        removed_by_id: sam,
        removed_at: new Date(answer.body.participant.removed_at),
      });
      expect(Number((await anasRow()).progress_value)).toBe(9);
      expect(push).not.toHaveBeenCalled();
      expect(live).not.toHaveBeenCalled();
    });

    it('a second tap keeps the first moment; let back in, everything is as it was', async () => {
      const first = await takeOut(sam, id, ana);
      expect(await takeOut(sam, id, ana)).toEqual(first);

      const back = { status: 200, body: { participant: { user_id: ana, removed_at: null } } };
      expect(await letBack(sam, id, ana)).toEqual(back);
      expect(await letBack(sam, id, ana)).toEqual(back);

      expect(names(await board(kim, id))).toEqual(['Ana', 'Kim']);
      expect(await numbers(id)).toEqual([2, 0, 3, 0]);
      expect(await anasRow()).toMatchObject({ removed_at: null, removed_by_id: null });
      expect((await log(ana, id, 10)).body.participation).toMatchObject({
        progress_value: 10,
        leaderboard_opted_in: true,
      });
      expect(push).not.toHaveBeenCalled();
    });

    it('a log or a lowered goal in the same moment neither counts nor brings them back', async () => {
      await takeOut(sam, id, ana);
      const repo = app.get(CommunityChallengesRepository);
      const late = { challengeId: id, userId: ana, now: new Date() };
      const twelve = (await anasRow()).progress_value.plus(3);
      expect(
        await repo.applyProgressAtomically({ ...late, incoming: twelve, target: twelve }),
      ).toBeNull();
      await prisma.communityChallenge.update({ where: { id }, data: { target_value: 5 } });
      expect(await repo.finishReached(id, new Date())).toEqual([kim]);
      expect(Number((await anasRow()).progress_value)).toBe(9);
      expect((await anasRow()).completed_at).toBeNull();
    });

    it('also somebody who has another coach now', async () => {
      await newCoach(ana, olga);
      expect((await takeOut(sam, id, ana)).status).toBe(200);
      expect((await one(ana, id)).status).toBe(404);
      expect(idsIn(await mine(ana))).toEqual([]);
      expect(names(await board(kim, id))).toEqual(['Kim']);
      expect(await numbers(id)).toEqual([1, 0, 2, 1]);
      expect((await ask(ana, 'POST', `challenges/${id}/join`)).status).toBe(404);
      expect((await letBack(sam, id, ana)).status).toBe(200);
      expect(idsIn(await mine(ana))).toEqual([id]);
    });

    it('the coach reads who is out, by name; nobody else does', async () => {
      await takeOut(sam, id, ana);
      const boards = await Promise.all([sam, kim, ola].map((who) => board(who, id)));
      expect(boards.map((b) => b.body.taken_out)).toEqual([
        [
          {
            user_id: ana,
            name: 'Ana Lindqvist',
            avatar_url: null,
            removed_at: (await anasRow()).removed_at?.toISOString(),
          },
        ],
        undefined,
        undefined,
      ]);
      expect((await one(kim, id)).body.challenge.taken_out_count).toBeUndefined();
      const old = await ask(sam, 'GET', `challenges/${id}/leaderboard`, undefined, {});
      expect(old.body.taken_out).toBeUndefined();
    });

    it('only the coach who runs it, and the platform owner: for everybody else it is not there', async () => {
      const nobodyElse = async (who: string, where = id) => {
        for (const answer of [
          await takeOut(who, where, kim),
          await letBack(who, where, ana),
          await takeOut(who, where, who),
        ]) {
          expect(answer).toEqual({ status: 404, body: await NOWHERE() });
        }
      };
      await takeOut(sam, id, ana);
      // A client, one who is out, the assistant, another coach's client, another coach.
      for (const who of [ben, ana, ola, stan, olga]) await nobodyElse(who);
      await prisma.communityWorkspaceBan.create({ data: { workspace_id: ws, user_id: ben } });
      await nobodyElse(ben);
      // A guest who came by the link of a public space and takes part.
      const forAll = await challenge(await space('public', [kim, stan]), { [kim]: 7, [stan]: 1 });
      await nobodyElse(stan, forAll);
      expect(names(await board(stan, forAll))).toEqual(['Kim', 'Stan']);
      // The coach's role was taken away.
      await prisma.user.update({ where: { id: sam }, data: { role: 'student' } });
      await nobodyElse(sam);
      await prisma.user.update({ where: { id: sam }, data: { role: 'coach' } });
      expect((await anasRow()).removed_at).not.toBeNull();
      expect(names(await board(kim, id))).toEqual(['Kim']);

      expect((await letBack(olive, id, ana)).status).toBe(200);
      // Somebody who never joined, somebody who does not exist, a challenge that does not exist.
      for (const answer of [
        await takeOut(sam, id, ben),
        await takeOut(sam, id, randomUUID()),
        await takeOut(sam, randomUUID(), ana),
      ]) {
        expect(answer).toEqual({ status: 404, body: await NOWHERE() });
      }
    });

    it('with the switch off nobody is taken out', async () => {
      process.env.FEATURE_COMMUNITY_CHALLENGES = 'false';
      const answer = await takeOut(sam, id, ana);
      process.env.FEATURE_COMMUNITY_CHALLENGES = 'true';
      expect(answer.status).toBe(503);
      expect((await anasRow()).removed_at).toBeNull();
    });
  });
});
