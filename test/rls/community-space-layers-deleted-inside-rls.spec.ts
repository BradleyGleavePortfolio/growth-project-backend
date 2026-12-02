// LO-COMMUNITY-LAYERS-BE-1 B1 (B-TEST): a deleted space keeps its parent_id, so the database trigger
// app.community_space_layout_check still counts it inside its section, while the server's own check
// (community-space-layout.ts, live rows only: archived_at IS NULL) does not. A coach who deletes the last space
// inside a nested section, then moves the outer section into another section, passes the server's check and is
// refused at commit (23514), which reaches the phone as a 500: the layout she sees as valid can never be saved.
// Every step runs through the real services on Postgres, as the coach does it from the phone.
import { randomUUID } from 'crypto';
import { HttpException } from '@nestjs/common';
import { PrismaClient, type User } from '@prisma/client';
import { CommunityCohortWriteRepository } from '../../src/community/cohorts/community-cohort-write.repository';
import { CommunityCohortWriteService } from '../../src/community/cohorts/community-cohort-write.service';
import { CommunityAccessService } from '../../src/community/community-access.service';
import { CommunityRepository } from '../../src/community/community.repository';
import type { PrismaService } from '../../src/prisma.service';
import { stub } from '../utils/trial-fakes';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error(
    'community-space-layers-deleted-inside-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.',
  );
}

type Place = { id: string; parent_id: string | null; sort_order: number };
type Layouts = {
  saveLayout(
    user: User,
    workspaceId: string,
    body: { spaces: Place[] },
  ): Promise<{ spaces: Place[] }>;
};

(DB_URL ? describe : describe.skip)(
  'B1: a deleted space inside a section never blocks a layout the server accepts',
  () => {
    const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
    const db = stub<PrismaService>(prisma);
    const foundation = new CommunityRepository(db);
    const cohorts = new CommunityCohortWriteService(
      new CommunityAccessService(db),
      new CommunityCohortWriteRepository(db),
    );
    const layouts = cohorts as unknown as Layouts;
    const coachId = randomUUID();
    const coach = stub<User>({ id: coachId, role: 'coach', coach_id: null });
    let ws = '';

    const outcome = (p: Promise<unknown>) =>
      p.then(
        () => 'ok',
        (e: unknown) => {
          if (e instanceof HttpException) {
            const body = e.getResponse() as { code?: string };
            return `${e.getStatus()} ${String(body.code)}`;
          }
          // Anything else is what the global filter turns into a 500.
          return `500 ${(e as Error).message.split('\n').filter(Boolean).pop() ?? ''}`;
        },
      );
    const make = async (name: string, kind: string, parent: string | null) =>
      (
        await cohorts.create(coach, ws, {
          name,
          kind,
          visibility: 'clients',
          ...(parent ? { parent_id: parent } : {}),
        } as never)
      ).cohort.id;
    const parentOf = async (id: string) =>
      (await prisma.communityCohort.findUnique({ where: { id }, select: { parent_id: true } }))
        ?.parent_id;

    beforeAll(async () => {
      await prisma.$executeRaw`INSERT INTO "User" ("id", "supabase_id", "email", "name", "role")
      VALUES (${coachId}, ${randomUUID()}, ${`layers-btest-${coachId}`}, 'RLS coach', 'coach'::"Role")`;
      ws = (await foundation.ensureWorkspaceForCoach(coachId))?.id ?? '';
    });
    afterAll(() => prisma.$disconnect());

    it('the coach deletes the last space inside Week 1, then moves Program into Shelf: the save is kept', async () => {
      // Program (section) > Week 1 (section) > Day 1 (chat), and Shelf (section) at the top level.
      const program = await make('B1 Program', 'section', null);
      const week = await make('B1 Week 1', 'section', program);
      const day = await make('B1 Day 1', 'chat', week);
      const shelf = await make('B1 Shelf', 'section', null);
      // DELETE /community/cohorts/:id of Day 1: Week 1 is now empty on every screen.
      await cohorts.archive(coach, day);
      // Done on Edit layout: Program goes inside Shelf (Program level 2, the empty Week 1 level 3).
      expect(
        await outcome(
          layouts.saveLayout(coach, ws, {
            spaces: [{ id: program, parent_id: shelf, sort_order: 0 }],
          }),
        ),
      ).toBe('ok');
      expect(await parentOf(program)).toBe(shelf);
      expect(await parentOf(week)).toBe(program);
    });
  },
);
