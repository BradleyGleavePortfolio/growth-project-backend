/**
 * CHALLENGE-SHARE-FIX-BE: "Share my progress" on a challenge for the whole community, on a real database.
 *
 * A person's yes to the board is a row of community_messages that no page shows as a message. The check on that
 * table decides whether it is stored, so only Postgres can say whether PUT .../leaderboard-opt-in answers. This
 * suite drives the real routes on a database built by the whole migration chain (CI job community-live-tests).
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
import { AnalyticsService } from '../../../src/analytics/analytics.service';
import { RolesGuard } from '../../../src/auth/roles.guard';
import { JwtAuthGuard } from '../../../src/auth/auth.guard';
import { PrismaService } from '../../../src/prisma.service';
import { CommunityActivityController } from '../../../src/community/activity/community-activity.controller';
import { CommunityActivityService } from '../../../src/community/activity/community-activity.service';
import { CommunityAccessService } from '../../../src/community/community-access.service';
import { CommunityChallengesController } from '../../../src/community/challenges/community-challenges.controller';
import {
  CHALLENGE_OPTIN_CONTEXT_TYPE,
  CommunityChallengesRepository,
} from '../../../src/community/challenges/community-challenges.repository';
import { CommunityChallengesService } from '../../../src/community/challenges/community-challenges.service';
import { CommunityMessagesController } from '../../../src/community/messages/community-messages.controller';
import { CommunityMessagesRepository } from '../../../src/community/messages/community-messages.repository';
import { CommunityMessagesService } from '../../../src/community/messages/community-messages.service';
import { CommunityModerationService } from '../../../src/community/moderation/community-moderation.service';
import { CommunityNotificationsService } from '../../../src/community/notifications/community-notifications.service';
import { PlanContextService } from '../../../src/community/plan-context/plan-context.service';
import { CommunityRealtimeService } from '../../../src/community/realtime/community-realtime.service';
import { CommunitySafetyService } from '../../../src/community/safety/community-safety.service';
import { CommunitySearchController } from '../../../src/community/search/community-search.controller';
import { CommunitySearchRepository } from '../../../src/community/search/community-search.repository';
import { CommunitySearchService } from '../../../src/community/search/community-search.service';
import { SearchIndexerService } from '../../../src/community/search/search-indexer.service';
import { spaceUnreadCounts } from '../../../src/community/space-reads/community-space-reads.service';
import { liveDbUrl } from '../_support/community-db';
import { insertLiveUsers } from '../_support/community-live-seed';

process.env.COMMUNITY_TEST_DATABASE_URL ??= process.env.TEST_DATABASE_URL;
const describeLive = liveDbUrl() ? describe : describe.skip;

if (!liveDbUrl()) {
  // eslint-disable-next-line no-console
  console.warn('[community-challenges-share] COMMUNITY_TEST_DATABASE_URL not set — skipped.');
}

const H_USER = 'x-test-user-id';

describeLive('sharing progress on a challenge for the whole community (live DB)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let baseUrl: string;
  let workspaceId: string;
  let spaceId: string;
  const coach = randomUUID();
  const kim = randomUUID();
  const sam = randomUUID();
  const otherCoach = randomUUID();
  const stranger = randomUUID();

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
    process.env.FEATURE_COMMUNITY_MESSAGES = 'true';
    process.env.FEATURE_COMMUNITY_SEARCH = 'true';
    delete process.env.FEATURE_COMMUNITY_API_ALLOWLIST;

    prisma = new PrismaService();
    await prisma.$connect();
    const moduleRef = await Test.createTestingModule({
      controllers: [
        CommunityChallengesController,
        CommunityMessagesController,
        CommunitySearchController,
        CommunityActivityController,
      ],
      providers: [
        CommunityChallengesService,
        CommunityChallengesRepository,
        CommunityMessagesService,
        CommunityMessagesRepository,
        CommunitySearchService,
        CommunitySearchRepository,
        CommunityActivityService,
        CommunityAccessService,
        CommunitySafetyService,
        RolesGuard,
        { provide: PrismaService, useValue: prisma },
        { provide: PlanContextService, useValue: {} },
        { provide: SearchIndexerService, useValue: {} },
        { provide: AnalyticsService, useValue: { capture: jest.fn() } },
        { provide: CommunityModerationService, useValue: {} },
        { provide: CommunityRealtimeService, useValue: { broadcastCommunityEvent: jest.fn() } },
        { provide: CommunityNotificationsService, useValue: { sendCommunityPush: jest.fn() } },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue(new HeaderAuthGuard())
      .compile();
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

  /** A challenge with a board, joined by both: Kim at 5, Sam at 3. No space: it is for the whole community. */
  async function challenge(cohort_id: string | null): Promise<string> {
    const { id } = await prisma.communityChallenge.create({
      data: {
        workspace_id: workspaceId,
        cohort_id,
        created_by_id: coach,
        title: '8 sessions',
        status: 'active',
        target_value: 8,
        leaderboard_enabled: true,
        participants: {
          create: [
            { workspace_id: workspaceId, user_id: kim, progress_value: 5 },
            { workspace_id: workspaceId, user_id: sam, progress_value: 3 },
          ],
        },
      },
    });
    return id;
  }

  async function call(userId: string, path: string, put?: unknown) {
    const res = await fetch(`${baseUrl}/community/${path}`, {
      method: put === undefined ? 'GET' : 'PUT',
      headers: { [H_USER]: userId, 'content-type': 'application/json' },
      body: JSON.stringify(put),
    });
    return { status: res.status, body: await res.json() };
  }

  const share = (userId: string, id: string, opted_in = true) =>
    call(userId, `challenges/${id}/leaderboard-opt-in`, { opted_in });
  const board = async (userId: string, id: string) =>
    (await call(userId, `challenges/${id}/leaderboard`)).body;
  const shares = (id: string) =>
    prisma.communityMessage.findMany({
      where: { plan_context_type: CHALLENGE_OPTIN_CONTEXT_TYPE, plan_context_id: id },
    });

  it('answers 200 with the fields it always had, and keeps one row', async () => {
    const id = await challenge(null);

    // Exactly these fields: the app in the store refuses an answer with one more or one less.
    const answer = {
      status: 200,
      body: {
        participation: {
          challenge_id: id,
          user_id: kim,
          progress_value: 5,
          target_value: 8,
          progress_fraction: 5 / 8,
          completed: false,
          completed_at: null,
          last_logged_at: null,
          leaderboard_opted_in: true,
        },
      },
    };
    expect(await share(kim, id)).toEqual(answer);
    expect(await share(kim, id)).toEqual(answer);

    const rows = await shares(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ sender_id: kim, cohort_id: null, kind: 'system', body: null });
  });

  it('shows who shares, and off again takes the person off the board', async () => {
    const id = await challenge(null);
    const closed = { available: false, opted_in: false, rows: [], next_cursor: null };
    expect(await board(sam, id)).toEqual(closed);

    await share(sam, id);
    const alone = {
      available: true,
      opted_in: true,
      rows: [{ user_id: sam, rank: 1, progress_value: 3, is_self: true }],
      next_cursor: null,
    };
    expect(await board(sam, id)).toEqual(alone); // Kim joined and has not said yes
    expect(await board(kim, id)).toEqual(closed);

    await share(kim, id);
    expect((await board(sam, id)).rows).toEqual([
      { user_id: kim, rank: 1, progress_value: 5, is_self: false },
      { user_id: sam, rank: 2, progress_value: 3, is_self: true },
    ]);

    const off = await share(kim, id, false);
    expect(off).toMatchObject({
      status: 200,
      body: { participation: { leaderboard_opted_in: false } },
    });
    expect(await board(sam, id)).toEqual(alone);
    expect(await board(kim, id)).toEqual(closed);
  });

  it('refuses a person who did not join and a client of another coach, and writes nothing', async () => {
    const id = await challenge(null);

    expect((await share(coach, id)).status).toBe(403);
    expect((await share(stranger, id)).status).toBe(404);

    expect(await shares(id)).toEqual([]);
  });

  it('a share is in no chat, no search, no Activity and no unread number', async () => {
    const send = (sender_id: string, body: string, parent?: { id: string; created_at: Date }) =>
      prisma.communityMessage.create({
        data: {
          workspace_id: workspaceId,
          cohort_id: spaceId,
          scope: 'cohort',
          sender_id,
          body,
          parent_message_id: parent?.id,
          parent_message_at: parent?.created_at,
        },
      });
    const question = await send(kim, 'Who shares progress');
    const reply = await send(sam, 'I share progress', question);
    for (const id of [await challenge(null), await challenge(spaceId)]) {
      expect((await share(sam, id)).status).toBe(200);
      expect(await shares(id)).toHaveLength(1);
    }

    const ids = (rows: Array<{ id: string }>) => rows.map((r) => r.id).sort();
    const both = ids([question, reply]);
    const chat = await call(kim, `cohorts/${spaceId}/messages`);
    expect(ids(chat.body.messages)).toEqual(both);
    const found = await call(kim, `workspaces/${workspaceId}/search?view=groups&q=progress`);
    expect(ids(found.body.messages)).toEqual(both);
    const activity = await call(kim, 'me/activity');
    expect(ids(activity.body.items)).toEqual([reply.id]);
    expect(activity.body.unread_count).toBe(1);
    expect((await spaceUnreadCounts(prisma, kim, [spaceId])).get(spaceId)).toBe(1);
  });
});
