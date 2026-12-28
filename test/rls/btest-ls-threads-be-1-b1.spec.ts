// LS-THREADS-BE-1, B1 of growth-project-backend#1475: the first line of a thread must not stand behind the line the
// person already had there, which is their line in the space. Red at 693478c0. Never merged by itself.
import { randomUUID } from 'crypto';
import { PrismaClient, type User } from '@prisma/client';
import { CommunityAccessService } from '../../src/community/community-access.service';
import type { CommunityImageStore } from '../../src/community/images/community-image-store';
import { CommunityMessagesRepository } from '../../src/community/messages/community-messages.repository';
import { CommunityMessagesService } from '../../src/community/messages/community-messages.service';
import type { CommunityNotificationsService } from '../../src/community/notifications/community-notifications.service';
import type { PlanContextService } from '../../src/community/plan-context/plan-context.service';
import type { CommunityRealtimeService } from '../../src/community/realtime/community-realtime.service';
import { CommunitySafetyService } from '../../src/community/safety/community-safety.service';
import { CommunitySpaceReadsService } from '../../src/community/space-reads/community-space-reads.service';
import { CommunityThreadsService } from '../../src/community/threads/community-threads.service';
import type { PrismaService } from '../../src/prisma.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('btest-ls-threads-be-1-b1: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

(DB_URL ? describe : describe.skip)('LS-THREADS-BE-1 B1: the first line of a thread (live)', () => {
  const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  const db = stub<PrismaService>(prisma);
  const access = new CommunityAccessService(db);
  const safety = new CommunitySafetyService(db);
  const repo = new CommunityMessagesRepository(db);
  const chat = new CommunityMessagesService(
    access,
    repo,
    stub<CommunityRealtimeService>({}),
    stub<PlanContextService>({}),
    safety,
    stub<CommunityNotificationsService>({}),
    stub<CommunityImageStore>({}),
  );
  const threads = new CommunityThreadsService(db, access, safety, chat, repo);
  const reads = new CommunitySpaceReadsService(db, access, safety);

  const [coach, kim, maya, ws, space] = Array.from({ length: 5 }, () => randomUUID());
  const me = stub<User>({ id: kim, role: 'student', coach_id: coach });
  const t0 = Date.now() - 3600_000;
  let tick = 0;
  const say = async (by: string, to?: string, alone = false): Promise<string> => {
    const first = to
      ? await prisma.communityMessage.findFirstOrThrow({ where: { id: to } })
      : null;
    const m = await prisma.communityMessage.create({
      data: {
        workspace_id: ws,
        cohort_id: space,
        scope: 'cohort',
        sender_id: by,
        body: `message ${++tick}`,
        created_at: new Date(t0 + tick * 1000),
        ...(first ? { parent_message_id: first.id, parent_message_at: first.created_at } : {}),
        ...(alone ? { in_space: false } : {}),
      },
    });
    return m.id;
  };
  const thread = async (id: string) => {
    const got = await threads.list(me, {});
    const { new_count, first_new_id } = got.threads.find((t) => t.thread_message_id === id) ?? {};
    return { new_threads: got.new_threads, new_count, first_new_id };
  };

  beforeAll(async () => {
    for (const [id, role, of] of [
      [coach, 'coach', null],
      [kim, 'student', coach],
      [maya, 'student', coach],
    ])
      await prisma.$executeRaw`INSERT INTO "User" ("id", "supabase_id", "email", "name", "role", "coach_id")
        VALUES (${id}, ${randomUUID()}, ${`b1-${id}`}, 'Name', ${role}::"Role", ${of})`;
    await prisma.$executeRaw`INSERT INTO "community_workspaces" ("id", "coach_id", "name", "slug", "updated_at")
      VALUES (${ws}::uuid, ${coach}, 'B1', ${`b1-${ws}`}, now())`;
    await prisma.$executeRaw`INSERT INTO "community_cohorts" ("id", "workspace_id", "name", "visibility", "status", "updated_at")
      VALUES (${space}::uuid, ${ws}::uuid, 'B1', 'members'::"CommunitySpaceVisibility", 'active', now())`;
    for (const id of [kim, maya])
      await prisma.$executeRaw`INSERT INTO "community_memberships" ("id", "workspace_id", "cohort_id", "user_id", "role", "status", "updated_at")
        VALUES (${randomUUID()}::uuid, ${ws}::uuid, ${space}::uuid, ${id}, 'student', 'active', now())`;
  });
  beforeEach(async () => {
    await prisma.$executeRaw`DELETE FROM "community_messages" WHERE "workspace_id" = ${ws}::uuid`;
    await prisma.$executeRaw`DELETE FROM "community_thread_reads" WHERE "cohort_id" = ${space}::uuid`;
    await prisma.$executeRaw`DELETE FROM "community_space_reads" WHERE "cohort_id" = ${space}::uuid`;
  });
  afterAll(() => prisma.$disconnect());

  it('60 old replies, all read in the space: the first page, read on the page of the thread, brings none of them back', async () => {
    const ask = await say(kim);
    let last = ask;
    for (let i = 0; i < 60; i++) last = await say(maya, ask);
    await reads.markRead(me, space, last);
    const nothing = { new_threads: 0, new_count: 0, first_new_id: null };
    expect(await thread(ask)).toEqual(nothing);
    const page = await threads.page(me, ask, {});
    expect(page.replies).toHaveLength(50);
    await threads.markRead(me, ask, { message_id: page.replies[49].id });
    expect(await thread(ask)).toEqual(nothing);
  });

  it('a reply in the thread alone, which the space never read, stays new; and once there is a line it decides', async () => {
    const ask = await say(kim);
    const one = await say(maya, ask);
    const alone = await say(maya, ask, true);
    const three = await say(maya, ask);
    await reads.markRead(me, space, three);
    expect(await thread(ask)).toEqual({ new_threads: 1, new_count: 1, first_new_id: alone });
    await threads.markRead(me, ask, { message_id: one });
    expect(await thread(ask)).toMatchObject({ new_threads: 1, first_new_id: alone });
    await threads.markRead(me, ask, { message_id: three });
    const four = await say(maya, ask);
    await reads.markRead(me, space, four);
    await threads.markRead(me, ask, { message_id: one });
    expect(await thread(ask)).toEqual({ new_threads: 1, new_count: 1, first_new_id: four });
  });
});
