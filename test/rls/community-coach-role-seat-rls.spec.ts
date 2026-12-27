// Seat LO, growth-project-backend#1466 round 1: the coach of a community whose role is the platform owner's, and a
// person who lost the coach role but still holds rows of their own in the community and is now somebody else's client.
import { randomUUID } from 'crypto';
import { PrismaClient, type Role, type User } from '@prisma/client';
import { CommunityAccessService } from '../../src/community/community-access.service';
import { CommunityRepository } from '../../src/community/community.repository';
import { CommunityService } from '../../src/community/community.service';
import { readersNow } from '../../src/community/community-space-access';
import { activitySpaces } from '../../src/community/activity/community-activity.service';
import { mentionable } from '../../src/community/messages/community-message-mentions';
import { CommunitySafetyService } from '../../src/community/safety/community-safety.service';
import type { PrismaService } from '../../src/prisma.service';
import { insertLiveUsers } from '../community/_support/community-live-seed';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') throw new Error('seat: CI=true but no TEST_DATABASE_URL');

(DB_URL ? describe : describe.skip)('seat LO: who coaches a community', () => {
  const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  const db = stub<PrismaService>(prisma);
  const access = new CommunityAccessService(db);
  const community = new CommunityService(db, new CommunityRepository(db), new CommunitySafetyService(db));
  const id = { holder: randomUUID(), other: randomUUID(), client: randomUUID() };
  const ws = { mine: randomUUID(), theirs: randomUUID() };
  const sp = { mine: randomUUID(), mineOpen: randomUUID(), theirs: randomUUID() };
  const me = (k: keyof typeof id): Promise<User> => prisma.user.findUniqueOrThrow({ where: { id: id[k] } });
  const as = (role: Role, coach: string | null = null) =>
    prisma.user.update({ where: { id: id.holder }, data: { role, coach_id: coach } });
  const status = (p: Promise<unknown>) =>
    p.then(
      () => 200,
      (e: { status?: number }) => e.status,
    );
  const seen = async () => {
    const u = await me('holder');
    return {
      coach: await access.isWorkspaceCoach(ws.mine, u.id),
      opens: await status(community.getWorkspace(u, ws.mine)),
      names: await status(community.renameWorkspace(u, ws.mine, 'Strength Club')),
      space: await status(community.getCohort(u, sp.mine)),
      openSpace: await status(community.getCohort(u, sp.mineOpen)),
      row: (await access.membershipInWorkspace(ws.mine, u.id)) !== null,
      readers: (await readersNow(db, ws.mine, sp.mine)).includes(u.id),
      hall: (await readersNow(db, ws.mine, null)).includes(u.id),
      called: (await mentionable(prisma, sp.mine, id.client, [u.id])).length,
      activity: (await activitySpaces(db, u.id, ws.mine)).length,
      theirs: await status(community.getCohort(u, sp.theirs)),
      theirsWorkspace: await status(community.getWorkspace(u, ws.theirs)),
    };
  };

  beforeAll(async () => {
    process.env.FEATURE_COMMUNITY_API = 'true';
    await insertLiveUsers(prisma, [
      [id.holder, 'coach', 'Person holder', null],
      [id.other, 'coach', 'Person other', null],
      [id.client, 'student', 'Person client', id.holder],
    ]);
    for (const [k, coach] of [['mine', id.holder], ['theirs', id.other]] as const)
      await prisma.communityWorkspace.create({
        data: { id: ws[k], coach_id: coach, name: 'Community', slug: `seat-${ws[k]}` },
      });
    const make = (key: string, workspace: string, name: string, visibility: 'clients' | 'public') =>
      prisma.communityCohort.create({
        data: { id: key, workspace_id: workspace, name, status: 'active', visibility },
      });
    await make(sp.mine, ws.mine, 'Everyone', 'clients');
    await make(sp.mineOpen, ws.mine, 'Open', 'public');
    await make(sp.theirs, ws.theirs, 'Everyone', 'clients');
    for (const c of [sp.mine, sp.mineOpen])
      await prisma.communityMembership.create({
        data: { workspace_id: ws.mine, cohort_id: c, user_id: id.holder, role: 'coach', status: 'active' },
      });
  }, 60_000);
  afterAll(() => prisma.$disconnect());

  const COACHES = {
    coach: true, opens: 200, names: 200, space: 200, openSpace: 200, row: true, readers: true, hall: true, called: 1, activity: 2,
  };
  it('a coach, with rows of their own', async () => {
    expect(await seen()).toEqual({ ...COACHES, theirs: 404, theirsWorkspace: 403 });
  });
  it('the same person as the platform owner keeps all of it', async () => {
    await as('owner');
    expect(await seen()).toEqual({ ...COACHES, theirs: 200, theirsWorkspace: 200 });
  });
  it('without the role and as the client of another coach: outside here, at home there', async () => {
    await as('student', id.other);
    expect(await seen()).toEqual({
      coach: false, opens: 403, names: 403, space: 404, openSpace: 404, row: false, readers: false, hall: false,
      called: 0, activity: 0, theirs: 200, theirsWorkspace: 200,
    });
    const client = await me('client');
    expect(await status(community.getWorkspace(client, ws.mine))).toBe(200);
    expect(await status(community.getCohort(client, sp.mine))).toBe(200);
  });
  it('with the role back', async () => {
    await as('coach');
    expect(await seen()).toEqual({ ...COACHES, theirs: 404, theirsWorkspace: 403 });
  });
});
