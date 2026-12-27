/** Review seat LO, walk of "Share my progress" on a whole-community challenge. Throwaway, never merged. */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join as pathJoin } from 'path';
import { z } from 'zod';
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
import { CommunityAccessService } from '../../../src/community/community-access.service';
import { CommunityRepository } from '../../../src/community/community.repository';
import { CommunityChallengesController } from '../../../src/community/challenges/community-challenges.controller';
import { CommunityChallengesRepository } from '../../../src/community/challenges/community-challenges.repository';
import { CommunityChallengesService } from '../../../src/community/challenges/community-challenges.service';
import { CommunityCoachInboxRepository } from '../../../src/community/inbox/community-coach-inbox.repository';
import { CommunityModerationService } from '../../../src/community/moderation/community-moderation.service';
import { CommunityNotificationsService } from '../../../src/community/notifications/community-notifications.service';
import { CommunityRealtimeService } from '../../../src/community/realtime/community-realtime.service';
import { CommunitySafetyService } from '../../../src/community/safety/community-safety.service';
import { insertLiveUsers } from '../_support/community-live-seed';

const URL_DB = process.env.TEST_DATABASE_URL ?? '';
const H = 'x-test-user-id';
const DIR = pathJoin(__dirname, '..', '..', '..', 'prisma', 'migrations', '20270502015200_challenge_share_shape');

// The store build's own reading of the answers (phone 108635be, src/api/communityChallengesApi.ts), word for word.
const ChallengeSchema = z
  .object({
    id: z.string().uuid(), workspace_id: z.string().uuid(), cohort_id: z.string().uuid().nullable(),
    created_by_user_id: z.string().uuid(), title: z.string(), description: z.string().nullable(),
    status: z.enum(['draft', 'active', 'completed', 'archived']),
    starts_at: z.string().datetime().nullable(), ends_at: z.string().datetime().nullable(),
    metric_key: z.string().nullable(), target_value: z.number().nullable(), unit: z.string().nullable(),
    leaderboard_enabled: z.boolean(), created_at: z.string().datetime(), updated_at: z.string().datetime(),
    archived: z.boolean(),
  }).strict();
const ParticipationSchema = z
  .object({
    challenge_id: z.string().uuid(), user_id: z.string().uuid(), progress_value: z.number(),
    target_value: z.number().nullable(), progress_fraction: z.number().nullable(), completed: z.boolean(),
    completed_at: z.string().datetime().nullable(), last_logged_at: z.string().datetime().nullable(),
    leaderboard_opted_in: z.boolean(),
  }).strict();
const Detail = z.object({ challenge: ChallengeSchema, participation: ParticipationSchema.nullable() }).strict();
const One = z.object({ participation: ParticipationSchema }).strict();
const Board = z
  .object({
    available: z.boolean(), opted_in: z.boolean(),
    rows: z.array(z.object({ user_id: z.string().uuid(), rank: z.number().int().positive(), progress_value: z.number(), is_self: z.boolean() }).strict()),
    next_cursor: z.string().uuid().nullable(),
  }).strict();

describe('LO walk (live DB)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let base: string;
  let ws: string;
  let space: string;
  let pub: string;
  const coach = randomUUID();
  const kim = randomUUID();
  const sam = randomUUID();
  const ann = randomUUID();
  const bob = randomUUID();
  const joe = randomUUID();
  const otherCoach = randomUUID();
  const guest = randomUUID();
  const crowd = Array.from({ length: 45 }, () => randomUUID());

  class HeaderAuthGuard implements CanActivate {
    async canActivate(ctx: ExecutionContext): Promise<boolean> {
      const req = ctx.switchToHttp().getRequest();
      const user = await prisma.user.findUnique({ where: { id: req.headers[H] ?? '' } });
      if (!user) throw new UnauthorizedException();
      req.user = user;
      return true;
    }
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = URL_DB.replace('connection_limit=1', 'connection_limit=6');
    process.env.FEATURE_COMMUNITY_API = 'true';
    process.env.FEATURE_COMMUNITY_CHALLENGES = 'true';
    delete process.env.FEATURE_COMMUNITY_API_ALLOWLIST;
    prisma = new PrismaService();
    await prisma.$connect();
    const mod = await Test.createTestingModule({
      controllers: [CommunityChallengesController],
      providers: [
        CommunityChallengesService, CommunityChallengesRepository, CommunityAccessService, CommunitySafetyService, RolesGuard,
        { provide: PrismaService, useValue: prisma },
        { provide: AnalyticsService, useValue: { capture: jest.fn() } },
        { provide: CommunityModerationService, useValue: {} },
        { provide: CommunityRealtimeService, useValue: { broadcastCommunityEvent: jest.fn() } },
        { provide: CommunityNotificationsService, useValue: { sendCommunityPush: jest.fn() } },
      ],
    }).overrideGuard(JwtAuthGuard).useValue(new HeaderAuthGuard()).compile();
    app = mod.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.listen(0, '127.0.0.1');
    base = await app.getUrl();
    await insertLiveUsers(prisma, [
      [coach, 'coach', 'Coach', null], [otherCoach, 'coach', 'Other', null],
      [kim, 'student', 'Kim', coach], [sam, 'student', 'Sam', coach], [ann, 'student', 'Ann', coach],
      [bob, 'student', 'Bob', coach], [joe, 'student', 'Joe', coach], [guest, 'student', 'Guest', otherCoach],
      ...crowd.map((id, i) => [id, 'student', `C${i}`, coach] as const),
    ]);
    const w = await prisma.communityWorkspace.create({ data: { coach_id: coach, name: 'WS', slug: `ws-${randomUUID().slice(0, 8)}` } });
    ws = w.id;
    space = (await prisma.communityCohort.create({ data: { workspace_id: ws, name: 'All', status: 'active', visibility: 'clients', is_default_space: true } })).id;
    pub = (await prisma.communityCohort.create({ data: { workspace_id: ws, name: 'Open', status: 'active', visibility: 'public', is_default_space: true } })).id;
    await prisma.communityMembership.create({ data: { workspace_id: ws, cohort_id: pub, user_id: guest, status: 'active', joined_at: new Date() } });
  }, 120000);

  afterAll(async () => {
    await app?.close();
    await prisma?.$disconnect();
  });

  async function call(who: string, method: string, path: string, body?: unknown) {
    const res = await fetch(`${base}/community/${path}`, {
      method, headers: { [H]: who, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  }
  const make = async (extra: object = {}): Promise<string> => {
    const r = await call(coach, 'POST', `workspaces/${ws}/challenges`, { title: '12 sessions', target_value: 12, unit: 'sessions', leaderboard_enabled: true, ...extra });
    expect(r.status).toBe(201);
    return Detail.parse(r.body).challenge.id;
  };
  const join = async (who: string, id: string) => {
    const r = await call(who, 'POST', `challenges/${id}/join`, {});
    expect(r.status).toBe(201);
    return One.parse(r.body).participation;
  };
  const share = (who: string, id: string, on = true) => call(who, 'PUT', `challenges/${id}/leaderboard-opt-in`, { opted_in: on });
  const board = async (who: string, id: string, q = '') => {
    const r = await call(who, 'GET', `challenges/${id}/leaderboard${q}`);
    expect(r.status).toBe(200);
    return Board.parse(r.body);
  };
  const rowsOf = (id: string, who?: string) => prisma.communityMessage.findMany({ where: { plan_context_type: 'community_challenge_optin', plan_context_id: id, ...(who ? { sender_id: who } : {}) } });
  async function run(file: string) {
    const st = readFileSync(pathJoin(DIR, file), 'utf8').replace(/--.*$/gm, '').split(';').map((s) => s.trim()).filter((s) => s && !/^(BEGIN|COMMIT)$/.test(s));
    await prisma.$transaction(async (tx) => { for (const s of st) await tx.$executeRawUnsafe(s); });
  }

  it('A the client: join, share, page again, log, board, stop, share again; before the migration it answers 500', async () => {
    const id = await make();
    await join(kim, id);
    await run('down.sql');
    expect((await share(kim, id)).status).toBe(500);
    expect(await rowsOf(id)).toEqual([]);
    await run('migration.sql');
    await run('migration.sql'); // twice
    const on = await share(kim, id);
    expect(on.status).toBe(200);
    expect(One.parse(on.body).participation.leaderboard_opted_in).toBe(true);
    const page = await call(kim, 'GET', `challenges/${id}`);
    expect(Detail.parse(page.body).participation?.leaderboard_opted_in).toBe(true);
    expect(await board(kim, id)).toMatchObject({ available: true, opted_in: true, rows: [{ user_id: kim, rank: 1, is_self: true }] });
    expect(One.parse((await share(kim, id, false)).body).participation.leaderboard_opted_in).toBe(false);
    expect((await share(kim, id, false)).status).toBe(200); // stop twice
    expect(await board(kim, id)).toMatchObject({ available: false, opted_in: false, rows: [] });
    expect(Detail.parse((await call(kim, 'GET', `challenges/${id}`)).body).participation?.leaderboard_opted_in).toBe(false);
    expect((await share(kim, id)).status).toBe(200); // and again
    const rows = await rowsOf(id, kim);
    expect(rows).toHaveLength(2);
    expect(rows.filter((r) => r.deleted_at === null)).toHaveLength(1);
    expect((await board(kim, id)).rows).toHaveLength(1);
  });

  it('B two taps in the same moment: one line on the board, one tap takes it back', async () => {
    const id = await make();
    await join(kim, id);
    const got = await Promise.all(Array.from({ length: 5 }, () => share(kim, id)));
    expect(got.map((g) => g.status)).toEqual([200, 200, 200, 200, 200]);
    console.log('LO-B rows after five taps at once', (await rowsOf(id)).length);
    expect((await board(kim, id)).rows).toHaveLength(1);
    await share(kim, id, false);
    expect((await rowsOf(id)).every((r) => r.deleted_at !== null)).toBe(true);
    expect(await board(kim, id)).toMatchObject({ available: false, opted_in: false });
  });

  it('C the coach: sees no board before their own yes, may join and share, sees the clients who share', async () => {
    const id = await make();
    await join(kim, id);
    await join(sam, id);
    await share(kim, id);
    expect(await board(coach, id)).toMatchObject({ available: false, opted_in: false, rows: [] });
    expect((await share(coach, id)).status).toBe(403);
    const repo = new CommunityRepository(prisma);
    console.log('LO-C first run before', await repo.coachFirstRun(ws, coach));
    await join(coach, id);
    expect((await share(coach, id)).status).toBe(200);
    expect((await board(coach, id)).rows.map((r) => r.user_id).sort()).toEqual([coach, kim].sort());
    console.log('LO-C first run after', await repo.coachFirstRun(ws, coach));
    // nothing in the coach's inbox, nothing unread
    const inbox = new CommunityCoachInboxRepository(prisma);
    expect(await inbox.unansweredMessages({ cohortIds: [space, pub], limit: 50, after: null, viewerId: coach })).toEqual([]);
    expect(await repo.countUnreadCohortMessages({ userId: coach, cohortIds: [space, pub], since: null })).toBe(0);
  });

  it('D ended, finished and removed challenges', async () => {
    const ended = await make({ starts_at: '2026-01-01T00:00:00.000Z', ends_at: '2026-02-01T00:00:00.000Z' });
    await join(kim, ended);
    expect((await share(kim, ended)).status).toBe(200);
    expect((await board(kim, ended)).rows).toHaveLength(1);
    const gone = await make();
    await join(kim, gone);
    expect((await share(kim, gone)).status).toBe(200);
    expect((await call(coach, 'POST', `challenges/${gone}/archive`, {})).status).toBe(201);
    expect((await share(kim, gone)).status).toBe(404);
    expect((await share(kim, gone, false)).status).toBe(404);
    expect((await call(kim, 'GET', `challenges/${gone}/leaderboard`)).status).toBe(404);
  });

  it('E who left, who is blocked, who is banned, who only joined a public space', async () => {
    const id = await make();
    for (const p of [kim, sam, ann, bob, joe]) {
      await join(p, id);
      expect((await share(p, id)).status).toBe(200);
    }
    expect((await call(guest, 'GET', `challenges/${id}`)).status).toBe(404);
    expect((await call(guest, 'POST', `challenges/${id}/join`, {})).status).toBe(404);
    expect((await share(guest, id)).status).toBe(404);
    expect((await call(otherCoach, 'GET', `challenges/${id}/leaderboard`)).status).toBe(404);
    await prisma.user.update({ where: { id: sam }, data: { coach_id: otherCoach } }); // moved to another coach
    await prisma.userBlock.create({ data: { blocker_id: kim, blocked_id: ann } });
    await prisma.communityWorkspaceBan.create({ data: { workspace_id: ws, user_id: bob, banned_by_id: coach } });
    for (const p of [sam, bob]) {
      expect((await share(p, id)).status).toBe(404);
      expect((await share(p, id, false)).status).toBe(404);
      expect((await call(p, 'GET', `challenges/${id}/leaderboard`)).status).toBe(404);
    }
    expect((await board(kim, id)).rows.map((r) => r.user_id).sort()).toEqual([kim, joe].sort());
    expect((await board(ann, id)).rows.map((r) => r.user_id).sort()).toEqual([ann, joe].sort());
    expect((await board(joe, id)).rows.map((r) => r.user_id).sort()).toEqual([joe, kim, ann].sort());
    // back with the coach: the yes of before stands again
    await prisma.user.update({ where: { id: sam }, data: { coach_id: coach } });
    console.log('LO-E on the board again after coming back', (await board(joe, id)).rows.some((r) => r.user_id === sam));
    await prisma.communityWorkspaceBan.deleteMany({ where: { workspace_id: ws } });
    await prisma.userBlock.deleteMany({ where: { blocker_id: kim } });
  });

  it('F account deletion marks the share like every other row, also without a space', async () => {
    const id = await make();
    await join(joe, id);
    await share(joe, id);
    await prisma.communityMessage.updateMany({ where: { sender_id: joe }, data: { body: null, visibility: 'removed', deleted_at: new Date() } });
    expect((await rowsOf(id))[0]).toMatchObject({ visibility: 'removed', cohort_id: null });
    expect(await board(joe, id)).toMatchObject({ available: false });
  });

  it('G 45 clients share: every one is on the board once', async () => {
    const id = await make();
    for (const [i, p] of crowd.entries()) {
      await join(p, id);
      await prisma.communityChallengeParticipation.update({ where: { challenge_id_user_id: { challenge_id: id, user_id: p } }, data: { progress_value: 45 - i } });
      expect((await share(p, id)).status).toBe(200);
    }
    const all: Array<{ user_id: string; rank: number }> = [];
    let cursor: string | null = null;
    const pages: number[] = [];
    do {
      const b: z.infer<typeof Board> = await board(crowd[24], id, `?limit=20${cursor ? `&cursor=${cursor}` : ''}`);
      all.push(...b.rows);
      pages.push(b.rows.length);
      cursor = b.next_cursor;
    } while (cursor);
    expect(pages).toEqual([20, 20, 5]);
    expect(all.map((r) => r.user_id)).toEqual(crowd);
    console.log('LO-G rank the 25th of 45 is told', all[24].rank);
  }, 60000);

  it('H the challenge of one space is as it was, and its yes is apart', async () => {
    const inSpace = await make({ cohort_id: space });
    const forAll = await make();
    await join(kim, inSpace);
    await join(kim, forAll);
    expect((await share(kim, inSpace)).status).toBe(200);
    expect((await rowsOf(inSpace))[0].cohort_id).toBe(space);
    expect(Detail.parse((await call(kim, 'GET', `challenges/${forAll}`)).body).participation?.leaderboard_opted_in).toBe(false);
    // down.sql takes back only the yes without a space, twice in a row is safe, and up again works
    await share(kim, forAll);
    await run('down.sql');
    await run('down.sql');
    expect((await board(kim, inSpace)).available).toBe(true);
    expect((await board(kim, forAll)).available).toBe(false);
    expect((await share(kim, forAll)).status).toBe(500);
    expect((await share(kim, forAll, false)).status).toBe(200);
    await run('migration.sql');
    expect((await share(kim, forAll)).status).toBe(200);
  });

  it('I a board the coach has not opened: the yes is kept, no rows', async () => {
    const id = await make({ leaderboard_enabled: false });
    await join(kim, id);
    expect((await share(kim, id)).status).toBe(200);
    expect(await board(kim, id)).toEqual({ available: false, opted_in: true, rows: [], next_cursor: null });
  });
});
