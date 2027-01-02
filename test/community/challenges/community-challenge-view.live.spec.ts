/**
 * CHALLENGE-LIST-BE: my progress in the list, who set it, how many share, and the space's dates and notify mode, on a
 * real database and through the real routes.
 *
 * The new challenge keys go out only with `x-client-challenge-view: 2`: the phone version in the store reads these
 * answers strictly, so without the header an answer must stay the same text (compared here as text, key for key).
 *
 * GATE: COMMUNITY_TEST_DATABASE_URL, set by the CI job community-live-tests. Unset: skipped with a logged reason.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import type { CommunitySpaceVisibility } from '@prisma/client';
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
import { ClientEntitlementGuard } from '../../../src/common/guards/client-entitlement.guard';
import { CommunityAccessService } from '../../../src/community/community-access.service';
import { membersNow } from '../../../src/community/community-space-access';
import { CommunityController } from '../../../src/community/community.controller';
import { CommunityRepository } from '../../../src/community/community.repository';
import { CommunityService } from '../../../src/community/community.service';
import { CommunityCohortWriteRepository } from '../../../src/community/cohorts/community-cohort-write.repository';
import { CommunityCohortMembersController } from '../../../src/community/cohorts/community-cohort-members.controller';
import { CommunityCohortMembersRepository } from '../../../src/community/cohorts/community-cohort-members.repository';
import { CommunityCohortMembersService } from '../../../src/community/cohorts/community-cohort-members.service';
import { CommunityCohortWriteController } from '../../../src/community/cohorts/community-cohort-write.controller';
import { CommunityCohortWriteService } from '../../../src/community/cohorts/community-cohort-write.service';
import { CommunityLeaveMuteController } from '../../../src/community/leave-mute/community-leave-mute.controller';
import { CommunityLeaveMuteService } from '../../../src/community/leave-mute/community-leave-mute.service';
import { CommunityChallengesController } from '../../../src/community/challenges/community-challenges.controller';
import { CommunityChallengesRepository } from '../../../src/community/challenges/community-challenges.repository';
import { CommunityChallengesService } from '../../../src/community/challenges/community-challenges.service';
import { CommunityModerationService } from '../../../src/community/moderation/community-moderation.service';
import { CommunityNotificationsService } from '../../../src/community/notifications/community-notifications.service';
import { CommunityRealtimeService } from '../../../src/community/realtime/community-realtime.service';
import { CommunitySafetyService } from '../../../src/community/safety/community-safety.service';
import { LeaderboardController } from '../../../src/leaderboard/leaderboard.controller';
import { LeaderboardService } from '../../../src/leaderboard/leaderboard.service';
import { PrismaService } from '../../../src/prisma.service';
import { liveDbUrl } from '../_support/community-db';
import { insertLiveUsers } from '../_support/community-live-seed';
import { stub } from '../safety/crisis-text-world';
import { withPictures } from '../../utils/pictures-stub';

const describeLive = liveDbUrl() ? describe : describe.skip;

if (!liveDbUrl()) {
  // eslint-disable-next-line no-console
  console.warn('[community-challenge-view] COMMUNITY_TEST_DATABASE_URL not set — skipped.');
}

const H_USER = 'x-test-user-id';
const VIEW = { 'x-client-challenge-view': '2' };
const PHOTO = 'https://example.test/maya.jpg';

describeLive('challenge list, page and board as the new phone reads them (live DB)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let baseUrl: string;
  let queries = 0;

  // Sam coaches everyone here but the stranger. Ola is Sam's client but is not in the chosen space.
  const [sam, kim, maya, ana, ben, cy, ola] = Array.from({ length: 7 }, () => randomUUID());
  const [otherCoach, stranger, boss] = [randomUUID(), randomUUID(), randomUUID()];
  const people = [sam, kim, maya, ana, ben, cy, ola, otherCoach, stranger, boss];
  let ws: string;
  let chosen: string; // chosen members: first names only
  let open: string; // open to all of Sam's clients: full names for Sam, and of Sam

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
    delete process.env.LEADERBOARD_ENABLED;

    prisma = new PrismaService({ log: [{ emit: 'event', level: 'query' }] });
    await prisma.$connect();
    stub<{ $on: (e: string, f: () => void) => void }>(prisma).$on('query', () => (queries += 1));
    const moduleRef = await Test.createTestingModule({
      controllers: [
        CommunityChallengesController,
        CommunityController,
        LeaderboardController,
        CommunityCohortWriteController,
        CommunityCohortMembersController,
        CommunityLeaveMuteController,
      ],
      providers: [
        CommunityCohortWriteService,
        CommunityCohortWriteRepository,
        CommunityCohortMembersService,
        CommunityCohortMembersRepository,
        CommunityLeaveMuteService,
        CommunityChallengesService,
        CommunityChallengesRepository,
        CommunityService,
        CommunityRepository,
        CommunityAccessService,
        CommunitySafetyService,
        LeaderboardService,
        RolesGuard,
        { provide: PrismaService, useValue: prisma },
        { provide: CommunityModerationService, useValue: {} },
        { provide: CommunityRealtimeService, useValue: { broadcastCommunityEvent: jest.fn() } },
        { provide: CommunityNotificationsService, useValue: { sendCommunityPush: jest.fn() } },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(ClientEntitlementGuard)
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
      [kim, 'student', 'Kim Ostrom', sam],
      [maya, 'student', 'Maya Lindqvist', sam],
      [ana, 'student', 'Ana Prieto', sam],
      [ben, 'student', 'Ben Okafor', sam],
      [cy, 'student', 'Cy Marsh', sam],
      [ola, 'student', 'Ola Brandt', sam],
      [otherCoach, 'coach', 'Other Coach', null],
      [stranger, 'student', 'Stranger Danger', otherCoach],
      [boss, 'owner', 'Olive Platt', null], // runs the platform, coaches nobody
    ]);
    withPictures(app.get(CommunityChallengesService), { [maya]: PHOTO });
    ws = await workspaceOf(sam);
    chosen = await space(ws, 'Spring group', 'members', [kim, maya, ana, ben, cy]);
    open = await space(ws, 'Everyone', 'clients');
  });

  afterAll(async () => {
    await prisma.communityWorkspace.deleteMany({
      where: { coach_id: { in: [sam, otherCoach] } },
    });
    await prisma.userProfile.deleteMany({ where: { user_id: maya } });
    await prisma.user.deleteMany({ where: { coach_id: { in: [sam, otherCoach] } } });
    await prisma.user.deleteMany({ where: { id: { in: people } } });
    await app.close();
    await prisma.$disconnect();
  });

  // Every case leaves the people as it found them.
  afterEach(async () => {
    await prisma.userBlock.deleteMany({ where: { blocker_id: { in: people } } });
    await prisma.communityWorkspaceBan.deleteMany({ where: { workspace_id: ws } });
    await prisma.user.updateMany({ where: { id: { in: [ana, ben] } }, data: { coach_id: sam } });
    await prisma.communityChallenge.deleteMany({ where: { workspace_id: ws } });
    await prisma.user.update({
      where: { id: maya },
      data: {
        name: 'Maya Lindqvist',
        deleted_at: null,
        full_name_shown: false,
        full_name_coach_id: null,
      },
    });
    await prisma.user.update({ where: { id: boss }, data: { name: 'Olive Platt' } });
    await prisma.communitySpaceRead.deleteMany({ where: { user_id: maya } });
    await prisma.communityMembership.deleteMany({ where: { user_id: maya, cohort_id: open } });
    await prisma.communityMembership.updateMany({
      where: { user_id: maya },
      data: { status: 'active' },
    });
  });

  const workspaceOf = async (coach_id: string) =>
    (
      await prisma.communityWorkspace.create({
        data: { coach_id, name: 'WS', slug: `ws-${randomUUID().slice(0, 8)}` },
      })
    ).id;

  async function space(
    workspace_id: string,
    name: string,
    visibility: CommunitySpaceVisibility,
    members: string[] = [],
    over: { starts_at?: Date; ends_at?: Date; kind?: 'announcement' } = {},
  ): Promise<string> {
    const { id } = await prisma.communityCohort.create({
      data: { workspace_id, name, visibility, status: 'active', ...over },
    });
    await prisma.communityMembership.createMany({
      data: members.map((user_id) => ({
        workspace_id,
        cohort_id: id,
        user_id,
        role: 'student' as const,
        status: 'active' as const,
      })),
    });
    return id;
  }

  const AT = new Date('2026-10-01T08:00:00.000Z');
  let minute = 0;
  /** A challenge of 12 sessions in a space, joined as told: person -> sessions so far, logged one after the other
   *  (0 sessions: joined, nothing logged yet). */
  async function challenge(
    cohort_id: string | null,
    joined: Record<string, number> = {},
    created_by_id = sam,
  ) {
    const { id } = await prisma.communityChallenge.create({
      data: {
        workspace_id: ws,
        cohort_id,
        created_by_id,
        title: '12 sessions in October',
        description: 'Any session counts.',
        status: 'active',
        starts_at: AT,
        metric_key: 'sessions',
        target_value: 12,
        unit: 'sessions',
        leaderboard_enabled: true,
        created_at: new Date(AT.getTime() + (minute += 1) * 60_000),
        updated_at: AT,
        participants: {
          create: Object.entries(joined).map(([user_id, n], i) => ({
            workspace_id: ws,
            user_id,
            progress_value: n,
            last_logged_at: n === 0 ? null : new Date(AT.getTime() + i),
          })),
        },
      },
    });
    return id;
  }

  /** Puts a person on the board, as the Share button does. */
  async function share(challengeId: string, cohort_id: string | null, ...ids: string[]) {
    for (const id of ids) {
      const repo = app.get(CommunityChallengesRepository);
      await repo.setOptIn({ workspaceId: ws, cohortId: cohort_id, challengeId, userId: id });
    }
  }

  async function put(userId: string, path: string, body: object) {
    const res = await fetch(`${baseUrl}/community/challenges/${path}`, {
      method: 'PUT',
      headers: { [H_USER]: userId, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  }

  async function get(userId: string, path: string, headers: Record<string, string> = {}) {
    const res = await fetch(`${baseUrl}${path}`, { headers: { [H_USER]: userId, ...headers } });
    const text = await res.text();
    return { status: res.status, text, body: JSON.parse(text) };
  }
  const list = (userId: string, headers = VIEW, query = '') =>
    get(userId, `/community/workspaces/${ws}/challenges${query}`, headers);
  const one = (userId: string, id: string, headers = VIEW) =>
    get(userId, `/community/challenges/${id}`, headers);
  const board = (userId: string, id: string, headers = VIEW, query = '') =>
    get(userId, `/community/challenges/${id}/leaderboard${query}`, headers);

  /** The database statements one request takes. */
  async function reads(ask: () => Promise<{ status: number }>): Promise<number> {
    const settle = () => new Promise((r) => setTimeout(r, 150));
    await settle();
    const before = queries;
    expect((await ask()).status).toBe(200);
    await settle();
    return queries - before;
  }

  // ── The list ────────────────────────────────────────────────────────────────────────────────────────────────────

  it('the list says my 7 of 12, nothing for one I did not join, and nobody else in it', async () => {
    const joined = await challenge(chosen, { [kim]: 7, [maya]: 11 });
    const notJoined = await challenge(chosen, { [maya]: 3 });
    const everybody = await challenge(null, {}, boss);
    await share(joined, chosen, kim, maya);

    const { status, text, body } = await list(kim);

    expect(status).toBe(200);
    const byId = new Map(body.challenges.map((c: { id: string }) => [c.id, c]));
    expect(byId.get(joined)).toMatchObject({
      my_participation: {
        challenge_id: joined,
        user_id: kim,
        progress_value: 7,
        target_value: 12,
        progress_fraction: 7 / 12,
        completed: false,
        completed_at: null,
        last_logged_at: AT.toISOString(),
        leaderboard_opted_in: true,
      },
      created_by: { first_name: 'Sam', is_coach: true },
      space: { id: chosen, name: 'Spring group' },
    });
    expect(byId.get(notJoined)).toMatchObject({ my_participation: null });
    expect(byId.get(everybody)).toMatchObject({
      my_participation: null,
      created_by: { first_name: 'Olive', is_coach: false },
      space: null,
    });
    expect(text).not.toContain(maya);
    expect(text).not.toMatch(/Harlow|Platt/);
  });

  it('sharing is mine alone: Maya shares, so my own mark stays off', async () => {
    const id = await challenge(chosen, { [kim]: 7, [maya]: 11 });
    await share(id, chosen, maya);

    const [mine, hers] = [(await list(kim)).body, (await list(maya)).body];

    expect(mine.challenges[0].my_participation.leaderboard_opted_in).toBe(false);
    expect(hers.challenges[0].my_participation.leaderboard_opted_in).toBe(true);
  });

  it('20 challenges take as many reads as 2', async () => {
    for (let i = 0; i < 20; i += 1) await challenge(i % 2 ? chosen : open, { [kim]: i });

    const two = await reads(() => list(kim, VIEW, '?limit=2'));
    const twenty = await reads(() => list(kim, VIEW, '?limit=20'));

    expect((await list(kim, VIEW, '?limit=20')).body.challenges).toHaveLength(20);
    expect(twenty).toBe(two);
  });

  // ── Without the header ──────────────────────────────────────────────────────────────────────────────────────────

  it('without the header the three answers are the text the store version reads, key for key', async () => {
    const id = await challenge(chosen, { [kim]: 7, [maya]: 11 });
    await share(id, chosen, kim, maya);
    const row = await prisma.communityChallenge.findUniqueOrThrow({ where: { id } });
    const part = await prisma.communityChallengeParticipation.findFirstOrThrow({
      where: { challenge_id: id, user_id: kim },
    });
    const asked = {
      id,
      workspace_id: ws,
      cohort_id: chosen,
      created_by_user_id: sam,
      title: '12 sessions in October',
      description: 'Any session counts.',
      status: 'active',
      starts_at: '2026-10-01T08:00:00.000Z',
      ends_at: null,
      metric_key: 'sessions',
      target_value: 12,
      unit: 'sessions',
      leaderboard_enabled: true,
      created_at: row.created_at.toISOString(),
      updated_at: '2026-10-01T08:00:00.000Z',
      archived: false,
    };
    const participation = {
      challenge_id: id,
      user_id: kim,
      progress_value: 7,
      target_value: 12,
      progress_fraction: 7 / 12,
      completed: false,
      completed_at: null,
      last_logged_at: part.last_logged_at?.toISOString(),
      leaderboard_opted_in: true,
    };
    const rows = [
      { user_id: maya, rank: 1, progress_value: 11, is_self: false },
      { user_id: kim, rank: 2, progress_value: 7, is_self: true },
    ];

    for (const headers of [{}, { 'x-client-challenge-view': '1' }]) {
      expect((await list(kim, stub(headers))).text).toBe(
        JSON.stringify({ challenges: [asked], next_cursor: null }),
      );
      expect((await one(kim, id, stub(headers))).text).toBe(
        JSON.stringify({ challenge: asked, participation }),
      );
      expect((await board(kim, id, stub(headers))).text).toBe(
        JSON.stringify({ available: true, opted_in: true, rows, next_cursor: null }),
      );
      expect((await board(ben, id, stub(headers))).text).toBe(
        JSON.stringify({ available: false, opted_in: false, rows: [], next_cursor: null }),
      );
    }
  });

  // ── One challenge and its board ─────────────────────────────────────────────────────────────────────────────────

  it('one challenge says who set it, its space and how many share', async () => {
    const id = await challenge(chosen, { [kim]: 7, [maya]: 11, [ana]: 2 });
    await share(id, chosen, maya, ana);

    const { body } = await one(kim, id);

    expect(body.challenge).toMatchObject({
      id,
      created_by: { first_name: 'Sam', is_coach: true },
      space: { id: chosen, name: 'Spring group' },
      sharing_count: 2,
    });
    expect(body.participation).toMatchObject({ progress_value: 7, leaderboard_opted_in: false });
    expect(body).not.toHaveProperty('sharing_count');
  });

  it('not sharing: no board, no row, the number 4; and only people I may see count', async () => {
    const id = await challenge(chosen, { [kim]: 7, [maya]: 11, [ana]: 2, [ben]: 5, [cy]: 0 });
    await share(id, chosen, maya, ana, ben, cy);
    const counts = async () => {
      const { body } = await board(kim, id);
      expect(body).toMatchObject({ available: false, opted_in: false, rows: [] });
      expect((await one(kim, id)).body.challenge.sharing_count).toBe(body.sharing_count);
      return body.sharing_count;
    };
    expect(await counts()).toBe(4);

    await prisma.userBlock.create({ data: { blocker_id: kim, blocked_id: maya } });
    expect(await counts()).toBe(3);
    await prisma.userBlock.deleteMany({ where: { blocker_id: kim } });
    await prisma.userBlock.create({ data: { blocker_id: maya, blocked_id: kim } });
    expect(await counts()).toBe(3);

    await prisma.communityWorkspaceBan.create({ data: { workspace_id: ws, user_id: ana } });
    expect(await counts()).toBe(2);

    await prisma.user.update({ where: { id: ben }, data: { coach_id: otherCoach } });
    expect(await counts()).toBe(1);

    // The number is the board's own: whoever shares sees as many rows, themselves included.
    await share(id, chosen, kim);
    const { body } = await board(kim, id);
    expect(body.rows.map((r: { user_id: string }) => r.user_id)).toEqual([kim, cy]);
    expect(body.sharing_count).toBe(2);
  });

  describe('who is no longer in the space', () => {
    let paid: string; // opens with a package; these five have it
    let package_id: string;
    const buyers = [kim, maya, ana, ben, cy];
    const mayas = { where: { client_user_id: maya } };

    beforeAll(async () => {
      ({ id: package_id } = await prisma.coachPackage.create({
        data: { coach_id: sam, name: 'Coaching', amount_cents: 15_000 },
      }));
      await prisma.clientPurchase.createMany({
        data: buyers.map((client_user_id) => ({
          client_user_id,
          coach_user_id: sam,
          package_id,
          amount_cents: 15_000,
          status: 'paid',
          entitlement_active: true,
          stripe_checkout_session_id: `session-${client_user_id}`,
          idempotency_key: `idem-${client_user_id}`,
        })),
      });
      // Maya also pays for one that opens the paid group and no other space.
      const extra = await prisma.coachPackage.create({
        data: { coach_id: sam, name: 'Meal plans', amount_cents: 5_000 },
      });
      await prisma.clientPurchase.create({
        data: {
          client_user_id: maya,
          coach_user_id: sam,
          package_id: extra.id,
          amount_cents: 5_000,
          status: 'paid',
          entitlement_active: true,
          stripe_checkout_session_id: 'session-extra',
          idempotency_key: 'idem-extra',
        },
      });
      paid = await space(ws, 'Paid group', 'package');
      await prisma.communityCohortPackage.createMany({
        data: [package_id, extra.id].map((id) => ({ cohort_id: paid, package_id: id })),
      });
    });
    afterAll(async () => {
      await prisma.communityCohort.delete({ where: { id: paid } });
      await prisma.clientPurchase.deleteMany({ where: { coach_user_id: sam } });
      await prisma.coachPackage.deleteMany({ where: { coach_id: sam } });
    });

    const row = (cohort_id: string) => ({ cohort_id_user_id: { cohort_id, user_id: maya } });
    const takenOut = (cohort_id: string, out: boolean) =>
      prisma.communityMembership.upsert({
        where: row(cohort_id),
        create: { workspace_id: ws, cohort_id, user_id: maya, role: 'student', status: 'removed' },
        update: { status: out ? 'removed' : 'active' },
      });
    const reader = () => ({ cohort_id: chosen, user_id: maya });
    const account = (deleted_at: Date | null) =>
      prisma.user.update({ where: { id: maya }, data: { deleted_at } });

    it.each<[string, () => string | null, () => Promise<unknown>, (() => Promise<unknown>) | null]>(
      [
        [
          'left it',
          () => chosen,
          () => prisma.communitySpaceRead.create({ data: { ...reader(), left_at: new Date() } }),
          () => prisma.communitySpaceRead.deleteMany({ where: reader() }),
        ],
        [
          'was taken out by the coach',
          () => chosen,
          () => takenOut(chosen, true),
          () => takenOut(chosen, false),
        ],
        [
          'has a package that ended',
          () => paid,
          () => prisma.clientPurchase.updateMany({ ...mayas, data: { entitlement_active: false } }),
          () => prisma.clientPurchase.updateMany({ ...mayas, data: { entitlement_active: true } }),
        ],
        [
          'was taken out of the whole community',
          () => null,
          () => Promise.all([takenOut(chosen, true), takenOut(open, true), takenOut(paid, true)]),
          () => Promise.all([takenOut(chosen, false), takenOut(open, false)]),
        ],
        ['closed the account', () => open, () => account(new Date()), null],
      ],
    )(
      'who %s stands on no board of it and is not counted, and can still stop sharing',
      async (_who, where, goes, comesBack) => {
        const id = await challenge(where(), { [kim]: 7, [maya]: 11, [ana]: 2 });
        await share(id, where(), kim, maya, ana);
        const standing = async () => {
          const { body } = await board(kim, id);
          const plain = (await board(kim, id, stub<typeof VIEW>({}))).body.rows;
          expect(plain).toEqual(
            plain.map((_: unknown, i: number) => expect.objectContaining({ rank: i + 1 })),
          );
          const on = body.rows.map((r: { user_id: string }) => r.user_id);
          expect(plain.map((r: { user_id: string }) => r.user_id)).toEqual(on);
          expect(body.sharing_count).toBe(on.length);
          expect((await one(kim, id)).body.challenge.sharing_count).toBe(on.length);
          return on;
        };
        expect(await standing()).toEqual([maya, kim, ana]);

        await goes();
        expect(await standing()).toEqual([kim, ana]);

        if (!comesBack) return;
        const off = await put(maya, `${id}/leaderboard-opt-in`, { opted_in: false });
        expect(off.status).toBe(200);
        expect(off.body.participation).toMatchObject({
          user_id: maya,
          leaderboard_opted_in: false,
        });
        await comesBack();
        expect(await standing()).toEqual([kim, ana]);
      },
    );

    /** The routes a person taps: leave the space, take somebody out of it, archive it. */
    const tap = async (who: string, method: 'POST' | 'DELETE', path: string) => {
      const headers = { [H_USER]: who };
      const res = await fetch(`${baseUrl}/community/cohorts/${path}`, { method, headers });
      expect(res.status).toBe(200);
    };
    const cys = (access_expires_at: Date | null) =>
      prisma.clientPurchase.updateMany({
        where: { client_user_id: cy },
        data: { access_expires_at },
      });
    const counted = async (id: string) => (await one(sam, id)).body.challenge.sharing_count;
    const inside = async (cohort_id: string) => [
      ...(await app
        .get(CommunityChallengesRepository)
        .takingPart({ workspace_id: ws, cohort_id }, [kim, maya, ana, ben, cy])),
    ];

    it.each<[CommunitySpaceVisibility, string[], string[], number]>([
      ['members', [kim, maya, ana, ben], [kim, ben], 0],
      ['clients', [kim, ana], [kim, ben, cy], 0], // the others enter as Sam's clients
      ['package', [kim, ana, cy], [kim, ben], 0], // Ben enters with the package; Cy's has run out
      ['public', [kim, maya, ana, ben], [kim, ben], 1], // another coach changes nothing there
    ])(
      'the coach archives a %s space: the people it had stay, who left or was taken out before does not',
      async (visibility, rows, had, afterwards) => {
        const past = await space(ws, 'Closed group', visibility, rows);
        if (visibility === 'package')
          await prisma.communityCohortPackage.create({ data: { cohort_id: past, package_id } });
        await cys(new Date(Date.now() - 60_000));
        const id = await challenge(past, { [kim]: 7, [maya]: 11, [ana]: 2, [ben]: 5 });
        await share(id, past, kim, maya, ana, ben);
        try {
          expect(await counted(id)).toBe(4);
          await tap(maya, 'POST', `${past}/leave`);
          await tap(sam, 'DELETE', `${past}/members/${ana}`);
          expect(await inside(past)).toEqual(had);
          expect(await counted(id)).toBe(2);

          for (const _twice of [1, 2]) {
            await tap(sam, 'DELETE', past);
            expect(await inside(past)).toEqual(had);
            expect(await counted(id)).toBe(2);
          }
          expect((await one(kim, id)).status).toBe(404);

          // A ban and another coach count there too, as in an open space.
          await prisma.communityWorkspaceBan.create({ data: { workspace_id: ws, user_id: kim } });
          await prisma.user.update({ where: { id: ben }, data: { coach_id: otherCoach } });
          expect(await counted(id)).toBe(afterwards);
        } finally {
          await cys(null);
          await prisma.communityCohort.delete({ where: { id: past } });
        }
      },
    );

    const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000);
    const shut = { entitlement_active: false };
    // Maya's package, then whether it still ran at an archive of now, and at one of yesterday.
    it.each<
      [string, object, { status: string; locked_out_at: Date | null } | null, boolean, boolean]
    >([
      ['is still running', {}, null, true, true],
      ['ran out an hour ago', { access_expires_at: ago(1) }, null, false, true],
      [
        'has a failed bill, in the days to pay it',
        { status: 'past_due', access_expires_at: ago(48) },
        { status: 'active', locked_out_at: null },
        true,
        true,
      ],
      [
        'has a failed bill and no days to pay it',
        { status: 'past_due', access_expires_at: ago(1) },
        null,
        false,
        true,
      ],
      [
        'was closed once for a bill that is paid since',
        {},
        { status: 'resolved', locked_out_at: ago(48) },
        true,
        true,
      ],
      [
        'was closed an hour ago for that bill',
        { ...shut, status: 'past_due', access_expires_at: ago(48) },
        { status: 'active', locked_out_at: ago(1) },
        false,
        true,
      ],
      [
        'was closed for that bill two days ago and cancelled now',
        { ...shut, status: 'canceled', canceled_at: ago(-1) },
        { status: 'abandoned', locked_out_at: ago(48) },
        false,
        false,
      ],
      [
        'was cancelled at once an hour ago, days before its end',
        { ...shut, status: 'canceled', canceled_at: ago(1), current_period_end: ago(-99) },
        null,
        false,
        true,
      ],
      [
        'was cancelled days ago and ended with its month an hour ago',
        {
          ...shut,
          status: 'canceled',
          canceled_at: ago(99),
          cancel_at_period_end: true,
          current_period_end: ago(1),
        },
        null,
        false,
        true,
      ],
      [
        'was cancelled an hour ago to end with a month nobody wrote down',
        { ...shut, status: 'canceled', canceled_at: ago(1), cancel_at_period_end: true },
        null,
        false,
        true,
      ],
      ['was paid back', { ...shut, status: 'refunded' }, null, false, false],
      ['was never paid', { ...shut, status: 'expired', canceled_at: ago(-1) }, null, false, false],
    ])(
      'an archived package space, whose package %s',
      async (_what, bought, due, now, yesterday) => {
        const had = async (rows: string[]) => {
          const past = await space(ws, 'Closed group', 'package', rows);
          await prisma.communityCohortPackage.create({ data: { cohort_id: past, package_id } });
          try {
            await tap(sam, 'DELETE', past);
            const today = await inside(past);
            const data = { archived_at: ago(24) };
            await prisma.communityCohort.update({ where: { id: past }, data });
            await prisma.communityMembership.updateMany({
              where: { cohort_id: past },
              data: { removed_at: data.archived_at },
            });
            return [today.includes(maya), (await inside(past)).includes(maya)];
          } finally {
            await prisma.communityCohort.delete({ where: { id: past } });
          }
        };
        const { id: purchase_id } = await prisma.clientPurchase.update({
          where: { idempotency_key: `idem-${maya}` },
          data: bought,
        });
        if (due) await prisma.dunningState.create({ data: { purchase_id, ...due } });
        try {
          expect([await had([maya]), await had([])]).toEqual([
            [now, yesterday],
            [now, yesterday],
          ]);
        } finally {
          await prisma.dunningState.deleteMany({ where: { purchase_id } });
          await prisma.clientPurchase.updateMany({
            ...mayas,
            data: {
              status: 'paid',
              entitlement_active: true,
              access_expires_at: null,
              canceled_at: null,
              cancel_at_period_end: false,
              current_period_end: null,
            },
          });
        }
      },
    );

    it('an archived package space keeps a helper, who never needed the package', async () => {
      const past = await space(ws, 'Closed group', 'package', [ola]);
      await prisma.communityMembership.updateMany({
        where: { cohort_id: past },
        data: { role: 'assistant' },
      });
      const place = { workspace_id: ws, cohort_id: past };
      const helper = async () => [
        ...(await app.get(CommunityChallengesRepository).takingPart(place, [ola])),
      ];
      try {
        expect(await helper()).toEqual([ola]);
        await tap(sam, 'DELETE', past);
        expect(await helper()).toEqual([ola]);
      } finally {
        await prisma.communityCohort.delete({ where: { id: past } });
      }
    });

    it('they can stop sharing, not start; and who never joined finds nothing there', async () => {
      const id = await challenge(chosen, { [kim]: 7, [maya]: 11 });
      await takenOut(chosen, true);

      const said = (who: string, opted_in: boolean) =>
        put(who, `${id}/leaderboard-opt-in`, { opted_in });
      expect((await said(maya, true)).status).toBe(404);
      expect((await one(maya, id)).status).toBe(404);
      for (const who of [ola, stranger]) {
        for (const opted_in of [true, false]) expect((await said(who, opted_in)).status).toBe(404);
      }
      // In the space, not joined: as before.
      expect(await said(cy, false)).toMatchObject({
        status: 403,
        body: { code: 'community.challenge.not_joined' },
      });
    });
  });

  it('the coach takes part in a community that has no space yet, a client does not', async () => {
    const place = { workspace_id: await workspaceOf(otherCoach), cohort_id: null };
    const repo = app.get(CommunityChallengesRepository);
    expect([...(await repo.takingPart(place, [otherCoach, stranger]))]).toEqual([otherCoach]);
  });

  it('who gets another coach leaves the board of a space, not of a public one', async () => {
    const everyone = await space(ws, 'Open to everyone', 'public', [kim, ben]);
    try {
      for (const [where, left] of [
        [chosen, [kim]],
        [everyone, [ben, kim]],
      ] as const) {
        const id = await challenge(where, { [kim]: 2, [ben]: 5 });
        await share(id, where, kim, ben);
        await prisma.user.update({ where: { id: ben }, data: { coach_id: otherCoach } });
        const { rows, sharing_count } = (await board(kim, id)).body;
        expect(rows.map((r: { user_id: string }) => r.user_id)).toEqual(left);
        expect(sharing_count).toBe(left.length);
        await prisma.user.update({ where: { id: ben }, data: { coach_id: sam } });
      }
    } finally {
      await prisma.communityCohort.delete({ where: { id: everyone } });
    }
  });

  // LS round 2, 1468: the server's own archive() also sets every row of the space to `removed`.
  it.each<[CommunitySpaceVisibility, string[]]>([
    ['members', [kim, maya, ana, ben]],
    ['clients', [kim, ana]], // two have a row, two enter as Sam's clients
  ])(
    'the coach archives a %s space: the people it had stay, who was taken out before does not',
    async (visibility, rows) => {
      const past = await space(ws, 'Last spring', visibility, rows);
      const id = await challenge(past, { [kim]: 7, [maya]: 11, [ana]: 2, [ben]: 5 });
      await share(id, past, kim, maya, ana, ben);
      const counted = async () => (await one(sam, id)).body.challenge.sharing_count;
      try {
        await prisma.communityMembership.updateMany({
          where: { cohort_id: past, user_id: ana },
          data: { status: 'removed', removed_at: new Date(Date.now() - 60_000) },
        });
        expect(await counted()).toBe(3);

        await new CommunityCohortWriteRepository(prisma).archive(past);
        expect(await counted()).toBe(3);
      } finally {
        await prisma.communityCohort.delete({ where: { id: past } });
      }
    },
  );

  // LS round 3, 1468: a space is archived once, whoever taps second changes nothing.
  it.each(['chat', 'section'] as const)(
    'the archive of a %s tapped twice at the same moment keeps the people it had',
    async (kind) => {
      const tap = (id: string) =>
        fetch(`${baseUrl}/community/cohorts/${id}`, {
          method: 'DELETE',
          headers: { [H_USER]: sam },
        }).then(async (res) => ({ status: res.status, body: await res.json() }));
      for (let i = 0; i < 12; i += 1) {
        const past = await space(ws, `Closed ${kind} ${i}`, 'members', [kim, maya, ana, ben]);
        await prisma.communityCohort.update({ where: { id: past }, data: { kind } });
        const id = await challenge(past, { [kim]: 7, [maya]: 11 });
        await share(id, past, kim, maya);
        try {
          const both = await Promise.all([tap(past), tap(past)]);
          expect(both).toMatchObject([
            { status: 200, body: { cohort: { status: 'archived' } } },
            { status: 200, body: { cohort: { status: 'archived' } } },
          ]);
          const [first, second] = both.map((b) => b.body.cohort.archived_at);
          expect(first).toBe(second);
          const rows = await prisma.communityMembership.findMany({ where: { cohort_id: past } });
          expect(rows.map((r) => [r.status, r.removed_at?.toISOString()])).toEqual(
            Array(4).fill(['removed', first]),
          );
          expect((await one(sam, id)).body.challenge.sharing_count).toBe(2);
        } finally {
          await prisma.communityCohort.delete({ where: { id: past } });
        }
      }
    },
  );

  it('an archived space that a change at the same moment set back is archived again under its first date, and takes nobody out', async () => {
    const past = await space(ws, 'Closed and changed', 'members', [kim]);
    try {
      const repo = new CommunityCohortWriteRepository(prisma);
      const { archived_at } = await repo.archive(past);
      await prisma.communityCohort.update({ where: { id: past }, data: { status: 'active' } });
      const kims = { where: { cohort_id_user_id: { cohort_id: past, user_id: kim } } };
      await prisma.communityMembership.update({
        ...kims,
        data: { status: 'active', removed_at: null }, // let in at the same moment
      });

      expect(await repo.archive(past)).toMatchObject({ status: 'archived', archived_at });
      expect(await prisma.communityMembership.findUnique(kims)).toMatchObject({
        status: 'active',
        removed_at: null,
      });
    } finally {
      await prisma.communityCohort.delete({ where: { id: past } });
    }
  });

  it('who took their yes back, or never joined, is not in the number', async () => {
    const id = await challenge(chosen, { [kim]: 7, [maya]: 11, [ana]: 2, [cy]: 4 });
    const other = await challenge(chosen, { [cy]: 1 });
    await share(id, chosen, maya, ana, ben); // Ben never joined
    await share(other, chosen, cy); // Cy shares, but on another challenge
    await app.get(CommunityChallengesRepository).clearOptIn(id, ana);

    expect((await board(kim, id)).body.sharing_count).toBe(1);
    expect((await one(kim, id)).body.challenge.sharing_count).toBe(1);
    const anas = (await list(ana)).body.challenges.find((c: { id: string }) => c.id === id);
    expect(anas.my_participation).toMatchObject({ progress_value: 2, leaderboard_opted_in: false });
  });

  it('a client reads the other clients by first name in every space, until one says yes; full names are for the coach, and of the coach, where all clients are', async () => {
    const [few, all, everybody] = [chosen, open, null]; // everybody: a challenge of the whole community
    for (const [cohort, full] of [
      [few, false],
      [all, true],
      [everybody, true], // the open space decides here too, the rule of the Hall
    ] as const) {
      const id = await challenge(cohort, { [kim]: 7, [maya]: 11, [sam]: 2 });
      await share(id, cohort, kim, maya, sam);
      const names = async (reader: string) => {
        const { text, body } = await board(reader, id);
        expect(text).not.toContain('example.test"');
        return { text, body, names: body.rows.map((r: { name: string }) => r.name) };
      };

      const kims = await names(kim);
      expect(kims.body.rows).toMatchObject([
        { user_id: maya, rank: 1, is_self: false, name: 'Maya', avatar_url: PHOTO },
        { user_id: kim, rank: 2, is_self: true, name: 'Kim', avatar_url: null },
        { user_id: sam, rank: 3, is_self: false, name: full ? 'Sam Harlow' : 'Sam' },
      ]);
      expect(kims.body.sharing_count).toBe(3);
      expect(kims.text).not.toMatch(/Lindqvist|Ostrom/);
      expect((await names(sam)).names).toEqual(
        full ? ['Maya Lindqvist', 'Kim Ostrom', 'Sam Harlow'] : ['Maya', 'Kim', 'Sam'],
      );

      // Maya said yes for Sam's clients: her full name where all of them are, still nobody else's.
      await prisma.user.update({
        where: { id: maya },
        data: { full_name_shown: true, full_name_coach_id: sam },
      });
      expect((await names(kim)).names).toEqual(
        full ? ['Maya Lindqvist', 'Kim', 'Sam Harlow'] : ['Maya', 'Kim', 'Sam'],
      );
      await prisma.user.update({
        where: { id: maya },
        data: { full_name_shown: false, full_name_coach_id: null },
      });
    }
  });

  it('a person without a saved name goes out as null, never as "Member" or an address', async () => {
    const id = await challenge(chosen, { [kim]: 7, [maya]: 11 }, boss);
    await share(id, chosen, kim, maya);
    for (const name of ['', ' ', 'olive@example.test']) {
      await prisma.user.updateMany({ where: { id: { in: [boss, maya] } }, data: { name } });

      const nobody = { first_name: null, is_coach: false };
      expect((await list(kim)).body.challenges[0].created_by).toEqual(nobody);
      expect((await one(kim, id)).body.challenge.created_by).toEqual(nobody);
      const { rows } = (await board(kim, id)).body;
      expect(rows.map((r: { name: string | null }) => r.name)).toEqual([null, 'Kim']);
    }
  });

  it('45 people share: the places run on over the pages, and mine is the true one', async () => {
    const crowd = Array.from({ length: 44 }, () => randomUUID());
    await insertLiveUsers(
      prisma,
      crowd.map((id, i) => [id, 'student', `Client ${i}`, sam] as const),
    );
    // 24 are ahead of Kim, 20 behind; a tie goes by who got there first, and 6 have logged nothing yet.
    const joined = Object.fromEntries(crowd.map((id, i) => [id, i < 24 ? 10 : i < 38 ? 1 : 0]));
    const id = await challenge(open, { ...joined, [kim]: 7 });
    await share(id, open, ...crowd, kim);

    for (const headers of [stub<typeof VIEW>({}), VIEW]) {
      const ranks: number[] = [];
      let mine: number | undefined;
      let cursor = '';
      do {
        const { body } = await board(kim, id, headers, `?limit=20${cursor}`);
        for (const r of body.rows) {
          ranks.push(r.rank);
          if (r.is_self) mine = r.rank;
        }
        cursor = body.next_cursor ? `&cursor=${body.next_cursor}` : '';
      } while (cursor);
      expect(ranks).toEqual(Array.from({ length: 45 }, (_, i) => i + 1));
      expect(mine).toBe(25);
    }

    // Someone ahead of Kim whom Kim blocked leaves no hole, on the page they would be on and after it.
    await prisma.userBlock.create({ data: { blocker_id: kim, blocked_id: crowd[0] } });
    const first = (await board(kim, id, VIEW, '?limit=20')).body;
    const second = (await board(kim, id, VIEW, `?limit=20&cursor=${first.next_cursor}`)).body;
    expect(first.rows.map((r: { rank: number }) => r.rank).concat(second.rows[0].rank)).toEqual(
      Array.from({ length: first.rows.length + 1 }, (_, i) => i + 1),
    );
    expect(second.rows.find((r: { is_self: boolean }) => r.is_self).rank).toBe(24);
    expect(first.sharing_count).toBe(44);
  });

  it('a tie goes by who reached the total first: saving it again, or less, moves nobody', async () => {
    const id = await challenge(open, { [kim]: 0, [maya]: 0, [ana]: 0 });
    await share(id, open, kim, maya, ana);
    const log = async (userId: string, progress_value: number) => {
      const { status, body } = await put(userId, `${id}/progress`, { progress_value });
      expect(status).toBe(200);
      return body.participation.last_logged_at;
    };
    const order = async () =>
      (await board(kim, id)).body.rows.map((r: { user_id: string }) => r.user_id);

    const reached = await log(maya, 6);
    await log(ana, 6);
    await log(kim, 5);
    expect(await order()).toEqual([maya, ana, kim]);

    expect(await log(maya, 6)).toBe(reached);
    expect(await log(maya, 2)).toBe(reached);
    expect(await order()).toEqual([maya, ana, kim]);

    // More is a new total: Kim passes both, and Maya at the same seven comes after.
    await log(kim, 7);
    expect(await log(maya, 7)).not.toBe(reached);
    expect(await order()).toEqual([kim, maya, ana]);

    // The total is kept with two decimals, so the same number with three is the same total: 8.123, and 8.125 (8.13).
    for (const [n, more] of [
      [8.123, 8.124],
      [8.125, 8.129],
    ]) {
      const first = await log(ana, n);
      await log(kim, n);
      for (const again of [n, more]) expect(await log(ana, again)).toBe(first);
      expect(await order()).toEqual([ana, kim, maya]);
    }
  });

  it('another coach client and a person outside the space read nothing at all', async () => {
    const id = await challenge(chosen, { [kim]: 7, [maya]: 11 });
    await share(id, chosen, kim, maya);

    for (const headers of [VIEW, stub<typeof VIEW>({})]) {
      expect((await list(stranger, headers)).status).toBe(404);
      for (const who of [stranger, ola]) {
        for (const ask of [one, board]) {
          const { status, text } = await ask(who, id, headers);
          expect(status).toBe(404);
          expect(text).not.toContain('sharing_count');
        }
      }
      expect((await list(ola, headers)).body).toEqual({ challenges: [], next_cursor: null });
    }
  });

  // ── The spaces ──────────────────────────────────────────────────────────────────────────────────────────────────

  describe('the spaces say when they run and how loud they are', () => {
    const [coach, client, buddy] = [randomUUID(), randomUUID(), randomUUID()];
    let home: string;
    const START = new Date('2026-10-05T00:00:00.000Z');
    const END = new Date('2026-11-29T00:00:00.000Z');

    beforeAll(async () => {
      await insertLiveUsers(prisma, [
        [coach, 'coach', 'Coach', null],
        [client, 'student', 'Client', coach],
        [buddy, 'student', 'Buddy', coach],
      ]);
      home = await workspaceOf(coach);
    });
    afterAll(async () => {
      await prisma.communityWorkspace.deleteMany({ where: { coach_id: coach } });
      await prisma.user.deleteMany({ where: { id: { in: [client, buddy, coach] } } });
    });

    const setting = (
      user_id: string,
      cohort_id: string,
      notify_mode: string | null,
      silenced_until: Date | null = null,
    ) =>
      prisma.communitySpaceRead.create({
        data: { user_id, cohort_id, notify_mode, silenced_until },
      });

    it('starts_at, ends_at and my own notify_mode, in the list and in one space alike', async () => {
      const hour = 3_600_000;
      const plain = await space(home, 'Plain', 'clients');
      const program = await space(home, 'Program', 'clients', [], {
        starts_at: START,
        ends_at: END,
      });
      const news = await space(home, 'News', 'clients', [], { kind: 'announcement' });
      const muted = await space(home, 'Muted', 'clients');
      const quiet = await space(home, 'Quiet for an hour', 'clients');
      const ranOut = await space(home, 'Quiet until yesterday', 'clients');
      await setting(client, muted, 'mute_all');
      await setting(client, quiet, 'all', new Date(Date.now() + hour));
      await setting(client, ranOut, 'all', new Date(Date.now() - 24 * hour));
      await setting(buddy, plain, 'mute_all'); // somebody else's choice

      const { body } = await get(client, '/community/cohorts');

      const of = Object.fromEntries(
        body.cohorts.map((c: Record<string, string | null>) => [
          c.id,
          [c.starts_at, c.ends_at, c.notify_mode],
        ]),
      );
      expect(of).toEqual({
        [plain]: [null, null, 'mute_low'],
        [program]: [START.toISOString(), END.toISOString(), 'mute_low'],
        [news]: [null, null, 'all'],
        [muted]: [null, null, 'mute_all'],
        [quiet]: [null, null, 'mute_all'],
        [ranOut]: [null, null, 'all'],
      });
      for (const [id, [starts_at, ends_at, notify_mode]] of Object.entries(
        stub<Record<string, unknown[]>>(of),
      )) {
        expect((await get(client, `/community/cohorts/${id}`)).body).toMatchObject({
          starts_at,
          ends_at,
          notify_mode,
        });
      }
    });

    it('30 spaces take as many reads as 3, and each still counts its own people', async () => {
      await prisma.communityCohort.deleteMany({ where: { workspace_id: home } });
      const three = [
        await space(home, 'First', 'clients'),
        await space(home, 'Mine', 'members', [client]),
        await space(home, 'Both', 'members', [client, buddy]),
      ];
      await prisma.communitySpaceRead.create({
        data: { user_id: buddy, cohort_id: three[0], left_at: new Date() },
      });
      const few = await reads(() => get(client, '/community/cohorts'));
      for (let i = 3; i < 30; i += 1) await space(home, `Space ${i}`, 'clients');

      const many = await reads(() => get(client, '/community/cohorts'));

      expect(many).toBe(few);
      const { cohorts } = (await get(client, '/community/cohorts')).body;
      expect(cohorts).toHaveLength(30);
      for (const c of cohorts) {
        const people = await membersNow(prisma, { id: c.id, workspace_id: home });
        expect([c.name, c.member_count]).toEqual([c.name, people.length]);
        expect([c.name, c.is_default]).toEqual([c.name, c.name === 'First']);
      }
      const size = new Map(
        cohorts.map((c: { id: string; member_count: number }) => [c.id, c.member_count]),
      );
      expect(three.map((id) => size.get(id))).toEqual([2, 2, 3]); // coach and client; the same; and Buddy
    });

    it('a coach whose role may not coach now is not counted, in the list and on the page of a space', async () => {
      const id = await space(home, 'Counted', 'clients');
      const counted = async () => {
        const { cohorts } = (await get(client, '/community/cohorts')).body;
        const listed = cohorts.find((c: { id: string }) => c.id === id)?.member_count;
        return [listed, (await membersNow(prisma, { id, workspace_id: home })).length];
      };
      expect(await counted()).toEqual([3, 3]); // the coach and two clients
      await prisma.user.update({ where: { id: coach }, data: { role: 'student' } });
      const without = await counted();
      await prisma.user.update({ where: { id: coach }, data: { role: 'coach' } });
      expect(without).toEqual([2, 2]);
    });
  });

  it('the list of spaces asks the access rule once for each person and space', async () => {
    // Everyone has a row in every space, as after a few months: the rows must not multiply the question.
    const home = await workspaceOf(otherCoach);
    const crowd = Array.from({ length: 6 }, () => randomUUID());
    await insertLiveUsers(
      prisma,
      crowd.map((id, i) => [id, 'student', `Guest ${i}`, otherCoach] as const),
    );
    const spaces: { id: string; workspace_id: string }[] = [];
    for (const name of ['One', 'Two', 'Three', 'Four'])
      spaces.push({ id: await space(home, name, 'members', crowd), workspace_id: home });

    const [counts, asked] = await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL track_functions = 'all'`);
      const facts = await new CommunityRepository(stub(tx)).spaceFacts(spaces);
      const [{ n }] = await tx.$queryRaw<{ n: number }[]>`
        SELECT calls::int AS "n" FROM pg_stat_xact_user_functions WHERE funcname = 'community_can_access'`;
      return [spaces.map((c) => facts(c.id).member_count), n];
    });

    expect(counts).toEqual([7, 7, 7, 7]); // six clients and their coach
    // The coach, six clients and the coach's stranger: eight people, four spaces.
    expect(asked).toBeLessThanOrEqual(8 * spaces.length);
  });

  it('a coach whose role was taken away is no longer among the people of a space', async () => {
    const home = await workspaceOf(otherCoach);
    const group = await space(home, 'Group', 'clients');
    const members = async () =>
      (await get(stranger, '/community/cohorts')).body.cohorts.find(
        (c: { id: string }) => c.id === group,
      ).member_count;
    const before = await members();

    await prisma.user.update({ where: { id: otherCoach }, data: { role: 'student' } });
    try {
      expect(await members()).toBe(before - 1);
    } finally {
      await prisma.user.update({ where: { id: otherCoach }, data: { role: 'coach' } });
    }
  });

  // ── /me/leaderboard ─────────────────────────────────────────────────────────────────────────────────────────────

  it('/me/leaderboard: a blocked and a banned person are gone and the ranks have no hole', async () => {
    const on = [kim, maya, ana, ben, cy];
    await prisma.user.updateMany({
      where: { id: { in: on } },
      data: { show_on_leaderboard: true },
    });
    // The more workouts, the higher: Maya 9, Ana 7, Ben 5, Kim 3, Cy 1.
    const logged: Array<[string, number]> = [
      [maya, 9],
      [ana, 7],
      [ben, 5],
      [kim, 3],
      [cy, 1],
    ];
    await prisma.clientSignal.createMany({
      data: logged.flatMap(([user_id, n]) =>
        Array.from({ length: n }, () => ({ user_id, signal_type: 'workout_logged' as const })),
      ),
    });
    const ranks = async (who: string) => {
      const { status, body } = await get(who, '/me/leaderboard');
      expect(status).toBe(200);
      return body.entries.map((e: { displayName: string; rank: number }) => [
        e.displayName.split(' ')[0],
        e.rank,
      ]);
    };
    expect(await ranks(kim)).toEqual([
      ['Maya', 1],
      ['Ana', 2],
      ['Ben', 3],
      ['Kim', 4],
      ['Cy', 5],
    ]);

    await prisma.userBlock.create({ data: { blocker_id: maya, blocked_id: kim } });
    await prisma.communityWorkspaceBan.create({ data: { workspace_id: ws, user_id: ben } });

    expect(await ranks(kim)).toEqual([
      ['Ana', 1],
      ['Kim', 2],
      ['Cy', 3],
    ]);
    expect((await get(kim, '/me/leaderboard')).body).toMatchObject({
      selfRank: 2,
      viewer: { is_opted_in: true, rank: 2 },
    });
    // The board opens when a client shares: with the header Ola, who does not, gets the number.
    const ola4 = (await get(ola, '/me/leaderboard', VIEW)).body;
    expect(ola4).toMatchObject({ entries: [], sharing_count: 4, viewer: { is_opted_in: false } });
    expect((await get(kim, '/me/leaderboard', VIEW)).body.sharing_count).toBe(3);
    expect((await get(ola, '/me/leaderboard')).body).not.toHaveProperty('sharing_count');
    // Maya blocked Kim: gone for Maya too; Cy is in no block and misses only the banned person.
    expect(await ranks(maya)).toEqual([
      ['Maya', 1],
      ['Ana', 2],
      ['Cy', 3],
    ]);
    expect(await ranks(cy)).toEqual([
      ['Maya', 1],
      ['Ana', 2],
      ['Kim', 3],
      ['Cy', 4],
    ]);
  });
});
