// LS step look on COMMUNITY-NAME-BE, live on the replayed chain with the real services. Never merged.
import { randomUUID } from 'crypto';
import { PrismaClient, type User } from '@prisma/client';
import { CommunityRepository } from '../../src/community/community.repository';
import { CommunityService } from '../../src/community/community.service';
import { CommunitySafetyService } from '../../src/community/safety/community-safety.service';
import type { PrismaService } from '../../src/prisma.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

(DB_URL ? describe : describe.skip)('LS step: the write asks again', () => {
  const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  const other = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  const db = stub<PrismaService>(prisma);
  const community = new CommunityService(
    db,
    new CommunityRepository(db),
    new CommunitySafetyService(db),
  );
  const outcome = (p: Promise<{ name: string }>) =>
    p.then(
      (r) => `200 ${r.name}`,
      (e: { status?: number; response?: { code?: string }; message?: string }) =>
        e.status ? `${e.status} ${e.response?.code}` : `500 ${String(e.message).slice(-120)}`,
    );
  let coach: User;
  let ws = '';
  const row = () => prisma.communityWorkspace.findUniqueOrThrow({ where: { id: ws } });

  beforeEach(async () => {
    process.env.FEATURE_COMMUNITY_API = 'true';
    const id = randomUUID();
    coach = await prisma.user.create({
      data: {
        id,
        supabase_id: randomUUID(),
        email: `ls-step-${id}@example.test`,
        name: 'Sam Rivera',
        role: 'coach',
      },
    });
    ws = (await new CommunityRepository(db).ensureWorkspaceForCoach(id))!.id;
  });
  afterAll(async () => {
    await prisma.$disconnect();
    await other.$disconnect();
  });

  it('LOCK a rename that waits for the transaction that archives the community writes nothing: 409', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((r) => (release = r));
    let locked: () => void = () => undefined;
    const ready = new Promise<void>((r) => (locked = r));
    const archive = other.$transaction(
      async (tx) => {
        await tx.communityWorkspace.update({
          where: { id: ws },
          data: { name: 'Archived community', archived_at: new Date() },
        });
        locked();
        await held;
      },
      { timeout: 20_000 },
    );
    await ready;
    let done = false;
    const saving = outcome(community.renameWorkspace(coach, ws, 'Strength Club')).finally(
      () => (done = true),
    );
    await pause(1500);
    const waited = !done;
    release();
    await archive;
    const answer = await saving;
    console.log(`LOCK waited=${waited} answer=${answer} stored=${(await row()).name}`);
    expect(waited).toBe(true);
    expect(answer).toBe('409 community.workspace.archived');
    expect((await row()).name).toBe('Archived community');
  });

  it('TWICE twenty saves at once: every answer is 200 with a name that was sent, one stays', async () => {
    const names = Array.from({ length: 20 }, (_v, i) => `Club ${i}`);
    const answers = await Promise.all(
      names.map((n) => outcome(community.renameWorkspace(coach, ws, n))),
    );
    for (const a of answers) expect(names.map((n) => `200 ${n}`)).toContain(a);
    expect(names).toContain((await row()).name);
  });

  it('ROW one save moves the name and the time of that row alone', async () => {
    const before = await row();
    expect(await outcome(community.renameWorkspace(coach, ws, 'Strength Club'))).toBe(
      '200 Strength Club',
    );
    const after = await row();
    expect(after).toEqual({ ...before, name: 'Strength Club', updated_at: after.updated_at });
    expect(after.updated_at.getTime()).toBeGreaterThan(before.updated_at.getTime());
  });
});
