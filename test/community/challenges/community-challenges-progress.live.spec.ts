/**
 * CHALLENGE-LOG-FIX-BE: a logged session is saved, on a real database.
 *
 * The two progress statements are raw SQL, so only Postgres can say whether they run. This suite calls the real
 * repository and the real PUT /community/challenges/:id/progress route on a database built by the whole migration
 * chain (`prisma migrate deploy`, CI job community-live-tests).
 *
 * GATE: COMMUNITY_TEST_DATABASE_URL, set by that job. Unset: skipped with a logged reason.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import {
  CanActivate,
  ExecutionContext,
  INestApplication,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import { RolesGuard } from '../../../src/auth/roles.guard';
import { JwtAuthGuard } from '../../../src/auth/auth.guard';
import { PrismaService } from '../../../src/prisma.service';
import { NotificationKind } from '../../../src/notifications/notification-kind';
import { CommunityAccessService } from '../../../src/community/community-access.service';
import { CommunityChallengesController } from '../../../src/community/challenges/community-challenges.controller';
import { CommunityChallengesRepository } from '../../../src/community/challenges/community-challenges.repository';
import { CommunityChallengesService } from '../../../src/community/challenges/community-challenges.service';
import { CommunityModerationService } from '../../../src/community/moderation/community-moderation.service';
import { CommunityNotificationsService } from '../../../src/community/notifications/community-notifications.service';
import { CommunityRealtimeService } from '../../../src/community/realtime/community-realtime.service';
import { CommunitySafetyService } from '../../../src/community/safety/community-safety.service';
import { liveDbUrl } from '../_support/community-db';
import { insertLiveUsers } from '../_support/community-live-seed';

const describeLive = liveDbUrl() ? describe : describe.skip;

if (!liveDbUrl()) {
  // eslint-disable-next-line no-console
  console.warn('[community-challenges-progress] COMMUNITY_TEST_DATABASE_URL not set — skipped.');
}

const H_USER = 'x-test-user-id';

describeLive('community challenge progress (live DB)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let repo: CommunityChallengesRepository;
  let baseUrl: string;
  let workspaceId: string;
  let spaceId: string;
  const coach = randomUUID();
  const kim = randomUUID();
  const sam = randomUUID();
  const otherCoach = randomUUID();
  const stranger = randomUUID();
  const push = { sendCommunityPush: jest.fn(async () => undefined) };

  /** The real guard puts the User row on the request; so does this one, from a header. */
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
        { provide: CommunityModerationService, useValue: {} },
        { provide: CommunityRealtimeService, useValue: { broadcastCommunityEvent: jest.fn() } },
        { provide: CommunityNotificationsService, useValue: push },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue(new HeaderAuthGuard())
      .compile();
    repo = moduleRef.get(CommunityChallengesRepository);
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();

    await insertLiveUsers(prisma, [
      [coach, 'coach', 'Coach', null],
      [kim, 'student', 'Kim', coach],
      [sam, 'student', 'Sam', coach],
      [otherCoach, 'coach', 'Other coach', null],
      [stranger, 'student', 'Stranger', otherCoach],
    ]);
    const workspace = await prisma.communityWorkspace.create({
      data: { coach_id: coach, name: 'WS', slug: `ws-${randomUUID().slice(0, 8)}` },
    });
    workspaceId = workspace.id;
    const space = await prisma.communityCohort.create({
      data: {
        workspace_id: workspaceId,
        name: 'Everyone',
        status: 'active',
        visibility: 'clients',
      },
    });
    spaceId = space.id;
  });

  afterAll(async () => {
    await prisma.communityWorkspace.deleteMany({ where: { coach_id: coach } });
    await prisma.user.deleteMany({
      where: { id: { in: [kim, sam, stranger, coach, otherCoach] } },
    });
    await app.close();
    await prisma.$disconnect();
  });

  beforeEach(() => push.sendCommunityPush.mockClear());

  /** A challenge in the space of all the coach's clients, joined by both, at 0. */
  async function challenge(target: number | null): Promise<string> {
    const { id } = await prisma.communityChallenge.create({
      data: {
        workspace_id: workspaceId,
        cohort_id: spaceId,
        created_by_id: coach,
        title: '8 sessions',
        status: 'active',
        target_value: target,
        participants: {
          create: [kim, sam].map((user_id) => ({ workspace_id: workspaceId, user_id })),
        },
      },
    });
    return id;
  }

  /** What the table holds: the total and whether it is finished. */
  async function stored(challengeId: string, userId: string): Promise<[number, boolean]> {
    const row = await prisma.communityChallengeParticipation.findUniqueOrThrow({
      where: { challenge_id_user_id: { challenge_id: challengeId, user_id: userId } },
    });
    return [row.progress_value.toNumber(), row.completed_at !== null];
  }

  const log = async (challengeId: string, incoming: number, target: number | null) => {
    const logged = await repo.applyProgressAtomically({
      challengeId,
      userId: kim,
      incoming: new Prisma.Decimal(incoming),
      target: target === null ? null : new Prisma.Decimal(target),
      now: new Date(),
    });
    if (logged === null) throw new Error('nothing was logged'); // null: taken out by the coach (CHALLENGE-STAY-BE)
    return logged;
  };

  async function put(challengeId: string, userId: string, progress_value: number) {
    const res = await fetch(`${baseUrl}/community/challenges/${challengeId}/progress`, {
      method: 'PUT',
      headers: { [H_USER]: userId, 'content-type': 'application/json' },
      body: JSON.stringify({ progress_value }),
    });
    return { status: res.status, body: await res.json() };
  }

  it('one log from 0 to 5 answers 5, the row holds 5, and no other row moves', async () => {
    const id = await challenge(8);
    const other = await challenge(8);

    const result = await log(id, 5, 8);

    expect(result.participation.progress_value.toNumber()).toBe(5);
    expect(result.completionTransitioned).toBe(false);
    expect(await stored(id, kim)).toEqual([5, false]);
    expect(await stored(id, sam)).toEqual([0, false]);
    expect(await stored(other, kim)).toEqual([0, false]);
  });

  it('a log of 3 after 5 still answers 5', async () => {
    const id = await challenge(8);
    await log(id, 5, 8);

    const result = await log(id, 3, 8);

    expect(result.participation.progress_value.toNumber()).toBe(5);
    expect(await stored(id, kim)).toEqual([5, false]);
  });

  it('two logs over the goal at once: exactly one finishes it, and a later log does not again', async () => {
    const id = await challenge(8);

    const both = await Promise.all([log(id, 9, 8), log(id, 10, 8)]);

    expect(both.filter((r) => r.completionTransitioned)).toHaveLength(1);
    expect(await stored(id, kim)).toEqual([10, true]);
    expect(await stored(id, sam)).toEqual([0, false]);

    const later = await log(id, 12, 8);
    expect(later.completionTransitioned).toBe(false);
    expect(later.participation.completed_at).not.toBeNull();
    expect(await stored(id, kim)).toEqual([12, true]);
  });

  it('a log marks no one else and no other challenge as finished', async () => {
    const id = await challenge(8);
    const other = await challenge(8);
    // Over the goal and not marked yet, as after a coach lowered the goal.
    await prisma.communityChallengeParticipation.updateMany({
      where: {
        OR: [
          { challenge_id: id, user_id: sam },
          { challenge_id: other, user_id: kim },
        ],
      },
      data: { progress_value: 9 },
    });

    expect((await log(id, 5, 8)).completionTransitioned).toBe(false);

    expect(await stored(id, sam)).toEqual([9, false]);
    expect(await stored(other, kim)).toEqual([9, false]);
  });

  it('an open-ended challenge never finishes by itself', async () => {
    const id = await challenge(null);

    const result = await log(id, 500, null);

    expect(result.completionTransitioned).toBe(false);
    expect(await stored(id, kim)).toEqual([500, false]);
  });

  it('PUT /community/challenges/:id/progress answers 200 with the new total for a person who joined', async () => {
    const id = await challenge(8);

    const five = await put(id, kim, 5);
    expect(five).toMatchObject({
      status: 200,
      body: { participation: { user_id: kim, progress_value: 5, completed: false } },
    });
    expect(await put(id, kim, 3)).toMatchObject({
      status: 200,
      body: { participation: { progress_value: 5 } },
    });
    expect(await stored(id, kim)).toEqual([5, false]);
    expect(push.sendCommunityPush).not.toHaveBeenCalled();
  });

  it('two logs over the goal at the same moment through the route: both 200, one message', async () => {
    const id = await challenge(8);

    const both = await Promise.all([put(id, kim, 8), put(id, kim, 8)]);

    expect(both.map((r) => r.status)).toEqual([200, 200]);
    // The log that did not finish it may answer the row as it read it a moment before; the table is the truth.
    expect(both.map((r) => r.body.participation.completed)).toContain(true);
    expect(await stored(id, kim)).toEqual([8, true]);
    expect(push.sendCommunityPush).toHaveBeenCalledTimes(1);
    expect(push.sendCommunityPush).toHaveBeenCalledWith(
      expect.objectContaining({
        recipientId: kim,
        kind: NotificationKind.COMMUNITY_CHALLENGE_MILESTONE,
        targetId: id,
      }),
    );
  });

  it('a person who did not join, and a client of another coach, are refused and nothing is written', async () => {
    const id = await challenge(8);

    expect((await put(id, coach, 5)).status).toBe(403);
    expect((await put(id, stranger, 5)).status).toBe(404);

    expect(
      await prisma.communityChallengeParticipation.count({ where: { challenge_id: id } }),
    ).toBe(2);
    expect(await stored(id, kim)).toEqual([0, false]);
  });
});
