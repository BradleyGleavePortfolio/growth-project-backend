/** Seat probe LO-CHALLENGE-LIFE-BE-1: member and coach from the start to the day after the end. Never merge. */
import { randomUUID } from 'node:crypto';
import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { JwtAuthGuard } from '../../src/auth/auth.guard';
import { RolesGuard } from '../../src/auth/roles.guard';
import { CommunityAccessService } from '../../src/community/community-access.service';
import { CommunityChallengesController } from '../../src/community/challenges/community-challenges.controller';
import { CommunityChallengesRepository } from '../../src/community/challenges/community-challenges.repository';
import { CommunityChallengesScheduler } from '../../src/community/challenges/community-challenges.scheduler';
import { CommunityChallengesService } from '../../src/community/challenges/community-challenges.service';
import { CommunityModerationService } from '../../src/community/moderation/community-moderation.service';
import { CommunityNotificationsService } from '../../src/community/notifications/community-notifications.service';
import { CommunityRealtimeService } from '../../src/community/realtime/community-realtime.service';
import { CommunityRepository } from '../../src/community/community.repository';
import { CommunitySafetyService } from '../../src/community/safety/community-safety.service';
import { NotificationsService } from '../../src/notifications/notifications.service';
import { PrismaService } from '../../src/prisma.service';
import { insertLiveUsers } from '../community/_support/community-live-seed';

const url = (process.env.TEST_DATABASE_URL ?? '').split('?')[0];
const H = 'x-test-user-id';
const VIEW = { 'x-client-challenge-view': '2' };
const HOUR = 3_600_000;
const at = (h: number) => new Date(Date.now() + h * HOUR);
const code = (why: string) => ({ code: `community.challenge.${why}` });
const any = (x: unknown): any => x;

describe('LO walk: a challenge from its start to the day after its end', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let base: string;
  let push: jest.SpyInstance;
  const [sam, kim, maya, ana, ben, cy, dee, ola, vic, olga] = Array.from({ length: 10 }, () => randomUUID());
  let ws: string;
  let hall: string; // open to every client of the coach, nobody has a row: the live layout
  let open: string; // public space

  class Auth implements CanActivate {
    async canActivate(c: ExecutionContext) {
      const req = c.switchToHttp().getRequest();
      const user = await prisma.user.findUnique({ where: { id: req.headers[H] ?? '' }, include: { profile: true } });
      if (!user) throw new UnauthorizedException();
      req.user = user;
      return true;
    }
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    process.env.FEATURE_COMMUNITY_API = 'true';
    process.env.FEATURE_COMMUNITY_PUSH = 'true';
    process.env.FEATURE_COMMUNITY_CHALLENGES = 'true';
    delete process.env.FEATURE_COMMUNITY_API_ALLOWLIST;
    prisma = new PrismaService();
    await prisma.$connect();
    const core = new NotificationsService(any(prisma));
    push = jest.spyOn(core, 'pushToUser').mockResolvedValue(any({ delivered: true, code: 'delivered' }));
    const community = new CommunityNotificationsService(core, any(prisma), any({ capture: jest.fn() }));
    const ref = await Test.createTestingModule({
      controllers: [CommunityChallengesController],
      providers: [
        CommunityChallengesService, CommunityChallengesRepository, CommunityChallengesScheduler,
        CommunityAccessService, CommunitySafetyService, RolesGuard,
        { provide: PrismaService, useValue: prisma },
        { provide: CommunityModerationService, useValue: {} },
        { provide: CommunityRealtimeService, useValue: { broadcastCommunityEvent: jest.fn() } },
        { provide: CommunityNotificationsService, useValue: community },
      ],
    }).overrideGuard(JwtAuthGuard).useValue({ canActivate: () => true }).compile();
    app = ref.createNestApplication();
    app.useGlobalGuards(new Auth());
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.listen(0, '127.0.0.1');
    base = await app.getUrl();
    await insertLiveUsers(prisma, [
      [sam, 'coach', 'Sam Harlow', null],
      [olga, 'coach', 'Olga Prieto', null],
      [ola, 'coach', 'Ola Brandt', null],
      [kim, 'student', 'Kim Ostrom', sam], [maya, 'student', 'Maya Reed', sam], [ana, 'student', 'Ana Silva', sam],
      [ben, 'student', 'Ben Cole', sam], [cy, 'student', 'Cy Dunn', sam], [dee, 'student', 'Dee Park', sam],
      [vic, 'student', 'Vic Stone', olga],
    ]);
    ws = (await prisma.communityWorkspace.create({ data: { coach_id: sam, name: 'WS', slug: `ws-${randomUUID().slice(0, 8)}` } })).id;
    hall = (await prisma.communityCohort.create({ data: { workspace_id: ws, name: 'General', visibility: 'clients', status: 'active' } })).id;
    open = (await prisma.communityCohort.create({ data: { workspace_id: ws, name: 'Open', visibility: 'public', status: 'active' } })).id;
    await prisma.communityMembership.create({ data: { workspace_id: ws, cohort_id: hall, user_id: ola, role: 'assistant', status: 'active' } });
    await prisma.communityMembership.create({ data: { workspace_id: ws, cohort_id: open, user_id: vic, role: 'student', status: 'active' } });
  });
  afterAll(async () => { await app?.close(); await prisma?.$disconnect(); });

  const ask = async (who: string, method: string, path: string, body?: object, headers: Record<string, string> = {}) => {
    const r = await fetch(`${base}/community/${path}`, {
      method, headers: { [H]: who, 'content-type': 'application/json', ...headers }, ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, body: any(await r.json()) };
  };
  const one = (who: string, id: string, h = {}) => ask(who, 'GET', `challenges/${id}`, undefined, h);
  const list = (who: string, q = '', h: Record<string, string> = VIEW) => ask(who, 'GET', `workspaces/${ws}/challenges${q}`, undefined, h);
  const board = (who: string, id: string, q = '', h: Record<string, string> = VIEW) => ask(who, 'GET', `challenges/${id}/leaderboard${q}`, undefined, h);
  const join = (who: string, id: string) => ask(who, 'POST', `challenges/${id}/join`);
  const log = (who: string, id: string, n: number) => ask(who, 'PUT', `challenges/${id}/progress`, { progress_value: n });
  const share = (who: string, id: string, opted_in = true) => ask(who, 'PUT', `challenges/${id}/leaderboard-opt-in`, { opted_in });
  const change = (who: string, id: string, b: object) => ask(who, 'PATCH', `challenges/${id}`, b);
  const move = (id: string, data: object) => prisma.communityChallenge.update({ where: { id }, data });
  const tick = (now?: Date) => app.get(CommunityChallengesScheduler).runOnce(now);
  const settle = () => new Promise((r) => setTimeout(r, 400));
  const start = async (over: object = {}) => {
    const r = await ask(sam, 'POST', `workspaces/${ws}/challenges`, {
      title: '12 sessions', cohort_id: hall, starts_at: at(1).toISOString(), ends_at: at(73).toISOString(),
      target_value: 12, unit: 'sessions', leaderboard_enabled: true, ...over,
    });
    expect(r.status).toBe(201);
    return r.body.challenge.id as string;
  };
  const crowd = async (id: string) => {
    const { challenge: c } = (await one(sam, id, VIEW)).body;
    const l = (await list(sam)).body.challenges.find((x: { id: string }) => x.id === id);
    expect([l.joined_count, l.finished_count, l.can_join_count]).toEqual([c.joined_count, c.finished_count, c.can_join_count]);
    return [c.joined_count, c.finished_count, c.can_join_count];
  };

  it('1 the whole walk in a space open to all clients, nobody with a row of their own', async () => {
    const id = await start();
    expect(await crowd(id)).toEqual([0, 0, 6]);
    for (const p of [kim, maya, ana]) expect((await join(p, id)).status).toBe(201);
    expect(await log(kim, id, 1)).toMatchObject({ status: 409, body: code('not_started') });
    expect(await ask(sam, 'POST', `challenges/${id}/end`)).toMatchObject({ status: 409, body: code('not_started') });
    expect((await list(kim)).body.challenges[0]).toMatchObject({ my_participation: { progress_value: 0 } });

    await move(id, { starts_at: at(-49) });
    expect((await log(kim, id, 7)).body.participation).toMatchObject({ progress_value: 7, completed: false });
    await log(maya, id, 3);
    await log(ana, id, 12);
    expect((await share(kim, id)).body.participation.leaderboard_opted_in).toBe(true);
    expect(await crowd(id)).toEqual([3, 1, 6]);
    const b = (await board(sam, id)).body;
    expect(b).toMatchObject({ available: true, opted_in: false, sharing_count: 1 });
    // Everybody in this space is a client of the same coach and the space is open to all of them.
    expect(b.rows.map((r: any) => [r.rank, r.name, r.progress_value])).toEqual([[1, expect.stringContaining('Kim'), 7]]);
    expect(JSON.stringify(b)).not.toContain(maya);

    push.mockClear();
    const lower = await change(sam, id, { title: 'Ten sessions', target_value: 7 });
    expect(lower).toMatchObject({ status: 200, body: { challenge: { title: 'Ten sessions', target_value: 7 } } });
    await settle();
    expect((await one(kim, id)).body.participation).toMatchObject({ completed: true });
    expect(push).toHaveBeenCalledTimes(1);
    const lines = await prisma.notification.findMany({ where: { user_id: { in: [kim, maya, ana] } }, select: { user_id: true, body: true, deep_link: true } });
    console.log('LINES', JSON.stringify(lines.map((l) => [l.user_id === kim ? 'kim' : l.user_id === ana ? 'ana' : 'maya', l.body, l.deep_link?.replace(id, '<id>')])));
    expect(lines.filter((l) => l.user_id === kim)).toHaveLength(1);
    expect(lines.filter((l) => l.user_id === maya)).toHaveLength(0);

    // The last minute counts; a minute after the end a log still lands (24 hours), nobody new joins.
    await move(id, { ends_at: at(1 / 60) });
    expect((await log(maya, id, 4)).body.participation.progress_value).toBe(4);
    await move(id, { ends_at: at(-1 / 60) });
    expect((await log(maya, id, 5)).body.participation.progress_value).toBe(5);
    expect(await join(ben, id)).toMatchObject({ status: 409, body: code('ended') });
    const before = new Date();
    const today = async () => (await new CommunityRepository(prisma).findTodayContent(ws, kim, new Date())).challenge?.id ?? null;
    expect(await today()).toBe(id);
    expect(await tick()).toBe(1);
    expect(await today()).toBeNull();
    expect((await prisma.communityChallenge.findUniqueOrThrow({ where: { id } })).updated_at.getTime()).toBeGreaterThanOrEqual(before.getTime() - 5);
    expect((await list(kim, '?status=completed')).body.challenges.map((c: any) => [c.id, c.status, c.my_participation.progress_value])).toEqual([[id, 'completed', 7]]);
    expect(await crowd(id)).toEqual([3, 2, 6]);

    // The day after.
    await move(id, { ends_at: at(-24.01) });
    expect(await log(maya, id, 7)).toMatchObject({ status: 409, body: code('ended') });
    expect((await one(maya, id)).body.participation).toMatchObject({ progress_value: 5, completed: false });
    expect((await board(kim, id)).body).toMatchObject({ available: true, opted_in: true, rows: [{ user_id: kim, is_self: true }] });
    expect((await share(kim, id, false)).status).toBe(200);
    expect((await board(sam, id)).body).toMatchObject({ available: true, rows: [], sharing_count: 0 });
    expect((await change(sam, id, { leaderboard_enabled: false })).status).toBe(409);

    // The store build: the answers without the header carry exactly the keys its strict shapes know.
    const plain = ['id', 'workspace_id', 'cohort_id', 'created_by_user_id', 'title', 'description', 'status', 'starts_at', 'ends_at', 'metric_key', 'target_value', 'unit', 'leaderboard_enabled', 'created_at', 'updated_at', 'archived'].sort();
    for (const who of [sam, kim]) {
      expect(Object.keys((await list(who, '', {})).body.challenges[0]).sort()).toEqual(plain);
      expect(Object.keys((await one(who, id)).body.challenge).sort()).toEqual(plain);
    }
    expect((await ask(sam, 'POST', `challenges/${id}/archive`)).status).toBe(201);
    expect((await one(kim, id)).status).toBe(404);
    expect((await ask(sam, 'POST', `challenges/${id}/end`)).status).toBe(404);
  });

  it('2 the same people: taken out, left, banned, blocked by the coach, blocked by each other', async () => {
    const id = await start({ starts_at: at(-2).toISOString() });
    for (const p of [kim, maya, ana, ben, cy]) { await join(p, id); await log(p, id, 12); await share(p, id); }
    const say = async (label: string) => {
      const b = (await board(sam, id)).body;
      const line = [label, await crowd(id), b.sharing_count, b.rows.length, b.rows.map((r: any) => r.rank).join('')];
      console.log('CROWD', JSON.stringify(line));
      return line;
    };
    expect(await say('all')).toEqual(['all', [5, 5, 6], 5, 5, '12345']);
    await prisma.communityMembership.create({ data: { workspace_id: ws, cohort_id: hall, user_id: cy, role: 'student', status: 'removed' } });
    expect(await say('Cy taken out')).toEqual(['Cy taken out', [4, 4, 5], 4, 4, '1234']);
    await prisma.communitySpaceRead.create({ data: { cohort_id: hall, user_id: ana, left_at: new Date() } });
    expect(await say('Ana left')).toEqual(['Ana left', [3, 3, 4], 3, 3, '123']);
    await prisma.userBlock.create({ data: { blocker_id: kim, blocked_id: maya } });
    await say('Kim blocks Maya');
    expect((await board(kim, id)).body.rows.map((r: any) => r.user_id)).not.toContain(maya);
    await prisma.userBlock.create({ data: { blocker_id: sam, blocked_id: ben } });
    await say('Sam blocks Ben');
    console.log('BEN READS', (await one(ben, id)).status, 'BEN JOINS', (await join(ben, id)).status);
    await prisma.userBlock.deleteMany({ where: { blocker_id: { in: [kim, sam] } } });
    await prisma.communitySpaceRead.deleteMany({ where: { user_id: ana } });
    await prisma.communityMembership.deleteMany({ where: { user_id: cy } });
    expect(await say('all back')).toEqual(['all back', [5, 5, 6], 5, 5, '12345']);
  });

  it('3 the board of the coach by pages, with somebody whose yes lapsed in the middle: places without a gap', async () => {
    const id = await start({ starts_at: at(-2).toISOString() });
    const totals: [string, number][] = [[kim, 9], [maya, 8], [ana, 7], [ben, 6], [cy, 5]];
    for (const [p, n] of totals) { await join(p, id); await log(p, id, n); await share(p, id); }
    await prisma.user.update({ where: { id: maya }, data: { coach_id: olga } });
    expect(await crowd(id)).toEqual([4, 0, 5]);
    await prisma.user.update({ where: { id: maya }, data: { coach_id: sam } });
    expect(await crowd(id)).toEqual([5, 0, 6]);
    const seen: unknown[] = [];
    let cursor: string | null = null;
    do {
      const { body } = await board(sam, id, `?limit=1${cursor ? `&cursor=${cursor}` : ''}`);
      expect(body.sharing_count).toBe(4);
      seen.push(...body.rows.map((r: any) => [r.rank, r.user_id]));
      cursor = body.next_cursor;
    } while (cursor && seen.length < 9);
    expect(seen).toEqual([[1, kim], [2, ana], [3, ben], [4, cy]]);
    expect((await share(maya, id)).body.participation.leaderboard_opted_in).toBe(true);
    expect((await board(maya, id)).body).toMatchObject({ opted_in: true, sharing_count: 5 });
    expect((await share(maya, id, false)).body.participation.leaderboard_opted_in).toBe(false);
    expect((await board(sam, id)).body.sharing_count).toBe(4);
    expect(await prisma.communityMessage.count({ where: { plan_context_id: id, sender_id: maya, deleted_at: null } })).toBe(0);
  });

  it('4 a public space: a visitor of another coach is counted, on the board by first name, and joins', async () => {
    const id = await start({ cohort_id: open, starts_at: at(-2).toISOString() });
    expect((await join(vic, id)).status).toBe(201);
    await log(vic, id, 4);
    await share(vic, id);
    const joinedKim = await join(kim, id);
    console.log('PUBLIC kim join', joinedKim.status, 'crowd', JSON.stringify(await crowd(id)), JSON.stringify((await board(sam, id)).body.rows.map((r: any) => [r.rank, r.name])));
    expect((await board(sam, id)).body.rows.map((r: any) => r.name)).toEqual(['Vic']);
    expect((await board(olga, id)).status).toBe(404);
  });

  it('5 the whole community, an archived space, an assistant, and a coach who is no coach any more', async () => {
    const id = await start({ cohort_id: undefined, starts_at: at(-2).toISOString() });
    await join(kim, id); await log(kim, id, 3);
    expect(await crowd(id)).toEqual([1, 0, 6]);
    expect((await ask(ola, 'POST', `challenges/${id}/end`)).status).toBe(403);
    expect((await change(ola, id, { title: 'x' })).status).toBe(403);
    expect((await board(ola, id)).body).toMatchObject({ available: false, rows: [] });
    expect((await one(ola, id, VIEW)).body.challenge.joined_count).toBeUndefined();

    const inHall = await start({ starts_at: at(-2).toISOString() });
    await join(kim, inHall); await log(kim, inHall, 3);
    await prisma.communityCohort.update({ where: { id: hall }, data: { archived_at: new Date(), status: 'archived' } });
    console.log('ARCHIVED SPACE', 'coach reads', (await one(sam, inHall)).status, 'kim reads', (await one(kim, inHall)).status, 'crowd', JSON.stringify(await crowd(inHall)), 'coach ends', (await ask(sam, 'POST', `challenges/${inHall}/end`)).status);
    await prisma.communityCohort.update({ where: { id: hall }, data: { archived_at: null, status: 'active' } });
    expect((await one(kim, inHall)).body.challenge.status).toBe('completed');

    // Coach gone: their clients have no coach; the challenge still closes on its day, and its people read nothing.
    await prisma.user.update({ where: { id: sam }, data: { role: 'student' } });
    expect((await ask(sam, 'POST', `challenges/${id}/end`)).status).toBeGreaterThanOrEqual(403);
    expect((await board(sam, id)).status === 404 || (await board(sam, id)).body.rows?.length === 0).toBe(true);
    await prisma.user.update({ where: { id: sam }, data: { role: 'coach' } });
    await move(id, { ends_at: at(-0.01) });
    expect(await tick()).toBe(1);
    // A client who left the coach: their own result is no longer readable, as before this change.
    await prisma.user.update({ where: { id: kim }, data: { coach_id: null } });
    console.log('LEFT COACH', (await one(kim, id)).status, (await board(kim, id)).status, JSON.stringify(await crowd(id)));
    await prisma.user.update({ where: { id: kim }, data: { coach_id: sam } });
    expect((await one(kim, id)).body.participation.progress_value).toBe(3);
  });

  it('6 end and change and join and log at the same moment: one state, no 500', async () => {
    for (let i = 0; i < 6; i++) {
      const id = await start({ starts_at: at(-2).toISOString() });
      await join(kim, id);
      const all = await Promise.all([
        ask(sam, 'POST', `challenges/${id}/end`), ask(sam, 'POST', `challenges/${id}/end`), change(sam, id, { title: 'Late', target_value: 5 }),
        join(maya, id), join(maya, id), log(kim, id, 6), tick(), change(sam, id, { unit: 'miles' }),
      ]);
      const st = all.map((a: any) => a.status ?? 'tick');
      expect(st.filter((s) => typeof s === 'number' && s >= 500)).toEqual([]);
      const row = await prisma.communityChallenge.findUniqueOrThrow({ where: { id } });
      expect(row).toMatchObject({ status: 'completed', unit: 'sessions' });
      if (i === 0) console.log('AT ONCE', JSON.stringify(st));
    }
  });

  it('7 a page of 20 challenges with 60 clients: how long the coach waits', async () => {
    const more = Array.from({ length: 54 }, () => randomUUID());
    await prisma.user.createMany({ data: more.map((id, i) => ({ id, supabase_id: `s-${id}`, email: `${id}@example.test`, role: 'student' as const, name: `P${i} X`, coach_id: sam })) });
    const spaces = Array.from({ length: 10 }, () => randomUUID());
    await prisma.communityCohort.createMany({ data: spaces.map((id, i) => ({ id, workspace_id: ws, name: `S${i}`, visibility: 'clients' as const, status: 'active' as const })) });
    for (let i = 0; i < 20; i++) {
      const c = await prisma.communityChallenge.create({ data: { workspace_id: ws, cohort_id: spaces[i % 10], created_by_id: sam, title: `T${i}`, status: 'active', target_value: 5, unit: 'x' } });
      await prisma.communityChallengeParticipation.createMany({ data: more.slice(0, 40).map((u) => ({ workspace_id: ws, challenge_id: c.id, user_id: u, progress_value: 1 })) });
    }
    const t = async (h: Record<string, string>) => { const a = Date.now(); const r = await list(sam, '?limit=20', h); return [Date.now() - a, r.body.challenges[0].joined_count, r.body.challenges[0].can_join_count]; };
    await t(VIEW);
    console.log('TIME with header', JSON.stringify(await t(VIEW)), 'without', JSON.stringify(await t({})));
  });
});
