// LS attack on COMMUNITY-NAME-BE, live on the replayed chain with the real services. Never merged.
import { randomUUID } from 'crypto';
import { PrismaClient, type User } from '@prisma/client';
import { executeErasureManifest } from '../../src/account-deletion/account-deletion.manifest';
import { CommunityRepository } from '../../src/community/community.repository';
import { CommunityService } from '../../src/community/community.service';
import { CommunitySafetyService } from '../../src/community/safety/community-safety.service';
import type { PrismaService } from '../../src/prisma.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();

(DB_URL ? describe : describe.skip)('LS attack: the name of a community', () => {
  const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  const db = stub<PrismaService>(prisma);
  const community = new CommunityService(
    db,
    new CommunityRepository(db),
    new CommunitySafetyService(db),
  );
  const status = (p: Promise<unknown>) =>
    p.then(
      () => 200,
      (e: { status?: number; message?: string }) => {
        if (!e.status) console.log(`RAW ERROR ${String(e.message).slice(-300)}`);
        return e.status ?? 500;
      },
    );
  type K = 'coach' | 'other' | 'client' | 'moved' | 'banned' | 'link' | 'team' | 'left' | 'owner';
  const id = {} as Record<K, string>;
  const user = async (k: K) =>
    stub<User>(await prisma.user.findUniqueOrThrow({ where: { id: id[k] } }));
  let ws = '';
  let ann = '';
  let every = '';
  let pub = '';

  beforeEach(async () => {
    process.env.FEATURE_COMMUNITY_API = 'true';
    const add = async (
      k: K,
      role: 'student' | 'coach' | 'owner',
      name: string,
      coach: K | null,
    ) => {
      id[k] = randomUUID();
      await prisma.user.create({
        data: {
          id: id[k],
          supabase_id: randomUUID(),
          email: `ls-name-${id[k]}@example.test`,
          name,
          role,
          coach_id: coach ? id[coach] : null,
        },
      });
    };
    await add('coach', 'coach', 'Sam Rivera', null);
    await add('other', 'coach', 'Lee Park', null);
    await add('owner', 'owner', 'Pat Hill', null);
    await add('team', 'coach', 'Kim Moss', null);
    await add('client', 'student', 'Ana Diaz', 'coach');
    await add('moved', 'student', 'Jo Reed', 'other');
    await add('banned', 'student', 'Al Fox', 'coach');
    await add('link', 'student', 'Bo Lee', 'other');
    await add('left', 'student', 'Cy Orr', 'coach');
    await prisma.userProfile.create({
      data: { user_id: id.coach, avatar_url: 'https://example.test/sam' },
    });
    await prisma.coachProfile.create({
      data: {
        user_id: id.coach,
        business_name: "Sam's Strength Club",
        invite_code: `GP-${randomUUID()}`,
      },
    });
    const w = await new CommunityRepository(db).ensureWorkspaceForCoach(id.coach);
    ws = w!.id;
    const spaces = await prisma.communityCohort.findMany({ where: { workspace_id: ws } });
    ann = spaces.find((s) => s.kind === 'announcement')!.id;
    every = spaces.find((s) => s.kind === 'chat')!.id;
    pub = (
      await prisma.communityCohort.create({
        data: { workspace_id: ws, name: 'Open', visibility: 'public', sort_order: 9 },
      })
    ).id;
    const joins = (k: K, cohort: string, role: 'student' | 'assistant' = 'student') =>
      prisma.communityMembership.create({
        data: {
          workspace_id: ws,
          cohort_id: cohort,
          user_id: id[k],
          role,
          status: 'active',
          joined_at: new Date(),
        },
      });
    await joins('client', every);
    await joins('moved', every);
    await joins('banned', every);
    await joins('link', pub);
    await joins('team', every, 'assistant');
    await joins('left', every);
    await prisma.communityWorkspaceBan.create({ data: { workspace_id: ws, user_id: id.banned } });
    for (const c of [ann, every]) {
      await prisma.communitySpaceRead.create({
        data: { cohort_id: c, user_id: id.left, left_at: new Date() },
      });
    }
  });
  afterAll(async () => prisma.$disconnect());

  it('who reads and who writes', async () => {
    const seen: Record<string, unknown> = {};
    for (const k of Object.keys(id) as K[]) {
      const u = await user(k);
      const get = await community.getWorkspace(u, ws).then(
        (r) =>
          `200 ${r.access} coach=${r.coach?.first_name ?? 'null'} suggested=${'suggested_name' in r}`,
        (e: { status: number }) => String(e.status),
      );
      const patch =
        k === 'coach' ? '-' : await status(community.renameWorkspace(u, ws, 'Taken over'));
      seen[k] = [get, patch];
    }
    console.log(`MATRIX ${JSON.stringify(seen)}`);
    expect((await prisma.communityWorkspace.findUniqueOrThrow({ where: { id: ws } })).name).toBe(
      'Community',
    );
    expect(seen).toEqual({
      coach: ['200 owner coach=Sam suggested=true', '-'],
      other: ['403', 403],
      owner: ['200 member coach=Sam suggested=false', 403],
      team: ['200 member coach=Sam suggested=false', 403],
      client: ['200 member coach=Sam suggested=false', 403],
      moved: ['403', 403],
      banned: ['403', 403],
      link: ['403', 403],
      left: ['200 member coach=Sam suggested=false', 403],
    });
  });

  it('twenty names at once, with readers beside them: one of them stays, nobody gets an error', async () => {
    const [coach, client] = [await user('coach'), await user('client')];
    const names = Array.from({ length: 20 }, (_v, i) => `Club ${i}`);
    const out = await Promise.all([
      ...names.map((n) => status(community.renameWorkspace(coach, ws, n))),
      ...names.map(() => status(community.getWorkspace(client, ws))),
      status(community.getMe(coach)),
    ]);
    expect(new Set(out)).toEqual(new Set([200]));
    expect(names).toContain((await community.getWorkspace(client, ws)).name);
    expect(await prisma.communityWorkspace.count({ where: { coach_id: id.coach } })).toBe(1);
  });

  it('odd characters reach the column without a 500', async () => {
    const coach = await user('coach');
    for (const name of [
      'Club \ud83d',
      '\ude00 Club',
      '\u200b\u200b',
      '\u202Ebulc',
      `C${'\u0301'.repeat(59)}`,
    ]) {
      const s = await status(community.renameWorkspace(coach, ws, name));
      const row = await prisma.communityWorkspace.findUniqueOrThrow({ where: { id: ws } });
      console.log(
        `ODD ${JSON.stringify(name).slice(0, 40)} -> ${s} stored ${JSON.stringify(row.name).slice(0, 40)}`,
      );
      expect(s).toBe(200);
    }
  });

  it('a deleted coach: the given name is gone, nobody writes it again, a client is outside', async () => {
    const [coach, client, team] = [await user('coach'), await user('client'), await user('team')];
    await community.renameWorkspace(coach, ws, "Sam's Strength Club");
    await prisma.$transaction(
      async (tx) => {
        await tx.user.update({
          where: { id: id.coach },
          data: {
            name: 'Deleted user',
            email: `deleted-${id.coach}@tombstone.invalid`,
            deleted_at: new Date(),
            coach_id: null,
          },
        });
        await executeErasureManifest(tx, {
          userId: id.coach,
          email: coach.email,
          tombstoneEmail: `deleted-${id.coach}@tombstone.invalid`,
          now: new Date(),
        });
      },
      { timeout: 60_000 },
    );
    const row = await prisma.communityWorkspace.findUniqueOrThrow({ where: { id: ws } });
    expect(row.name).toBe('Archived community');
    expect(await status(community.renameWorkspace(coach, ws, 'Back again'))).toBe(409);
    expect(
      await status(
        community
          .getWorkspace(client, ws)
          .then(async () => community.getWorkspace(await user('client'), ws)),
      ),
    ).toBe(403);
    const t = await community.getWorkspace(team, ws).then(
      (r) => JSON.stringify(r),
      (e: { status: number }) => String(e.status),
    );
    console.log(`GONE team member reads ${t}`);
    expect(t).not.toMatch(/Sam/);
  });

  it('a coach moved back to role student: may the name still be written', async () => {
    await prisma.user.update({ where: { id: id.coach }, data: { role: 'student' } });
    const s = await status(community.renameWorkspace(await user('coach'), ws, 'Still mine'));
    const read = await community.getWorkspace(await user('client'), ws);
    console.log(`DEMOTED ${s}; a client reads ${read.name}`);
    expect(s).toBe(403);
  });

  it('a block either way hides the coach from that one person, and the photo with it', async () => {
    for (const [a, b] of [
      ['coach', 'client'],
      ['client', 'coach'],
    ] as Array<[K, K]>) {
      const row = await prisma.userBlock.create({ data: { blocker_id: id[a], blocked_id: id[b] } });
      expect((await community.getWorkspace(await user('client'), ws)).coach).toBeNull();
      expect((await community.getWorkspace(await user('team'), ws)).coach?.first_name).toBe('Sam');
      await prisma.userBlock.delete({ where: { id: row.id } });
      expect((await community.getWorkspace(await user('client'), ws)).coach?.first_name).toBe(
        'Sam',
      );
    }
  });
});
