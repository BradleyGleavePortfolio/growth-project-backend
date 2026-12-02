// LS-COMMUNITY-LAYERS-BE-1 B-TEST for b#1272 B1 (lens LS, round 1). A space the coach deletes keeps its parent_id
// (archive() sets status and archived_at only; archiveSection lifts live spaces only). The server's layout check reads
// live spaces only (inLayoutLock: archived_at null), but the trigger app.community_space_layout_check counts every row
// below a moved section, deleted ones included. So a layout the server accepts is refused at commit (23514): the
// error is not an HttpException, the global filter answers 500, and the coach can never make that move (a deleted
// space cannot be sent, restored or moved). Each case builds its spaces through the real services on Postgres.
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
    'community-space-layers-archived-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.',
  );
}

type Place = { id: string; parent_id: string | null; sort_order: number };
type Layouts = {
  saveLayout(user: User, workspaceId: string, body: { spaces: Place[] }): Promise<unknown>;
};

(DB_URL ? describe : describe.skip)(
  'b#1272 B1: a deleted space never blocks a layout the server accepts',
  () => {
    const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
    const db = stub<PrismaService>(prisma);
    const access = new CommunityAccessService(db);
    const foundation = new CommunityRepository(db);
    const cohorts = new CommunityCohortWriteService(access, new CommunityCohortWriteRepository(db));
    const layouts = cohorts as unknown as Layouts;
    const coachId = randomUUID();
    const coach = stub<User>({ id: coachId, role: 'coach', coach_id: null });
    let ws = '';
    const make = async (name: string, kind: string, parent: string | null) =>
      (
        await cohorts.create(coach, ws, {
          name: `BT ${name} ${randomUUID().slice(0, 8)}`,
          kind,
          visibility: 'clients',
          ...(parent ? { parent_id: parent } : {}),
        } as never)
      ).cohort.id;
    const parentOf = async (id: string) =>
      (
        await prisma.communityCohort.findUniqueOrThrow({
          where: { id },
          select: { parent_id: true },
        })
      ).parent_id;
    // 'ok', the HTTP refusal, or what reaches the global filter (any non-HttpException answers 500).
    const outcome = (p: Promise<unknown>) =>
      p.then(
        () => 'ok',
        (e: unknown) => {
          if (e instanceof HttpException)
            return `${e.getStatus()} ${JSON.stringify(e.getResponse())}`;
          const err = e as { code?: string; meta?: { code?: string }; message?: string };
          const said = String(err.message ?? e).match(/23514|layout rules/g) ?? [];
          return `500 (${err.code ?? err.meta?.code ?? 'no code'} ${said.join(' ')})`;
        },
      );

    beforeAll(async () => {
      await prisma.$executeRaw`INSERT INTO "User" ("id", "supabase_id", "email", "name", "role", "coach_id")
      VALUES (${coachId}, ${randomUUID()}, ${`space-layers-bt-${coachId}`}, 'RLS person', 'coach'::"Role", NULL)`;
      ws = (await foundation.ensureWorkspaceForCoach(coachId))?.id ?? '';
    });
    afterAll(() => prisma.$disconnect());

    it('moving a section whose deleted chat would sit at level 4 is saved (the live layout is 3 levels)', async () => {
      const A = await make('A', 'section', null);
      const B = await make('B', 'section', A);
      const C = await make('C', 'chat', B);
      await cohorts.archive(coach, C);
      const N = await make('N', 'section', null);
      // After the move the live layout is N > A > B, and B holds no live space: inside every rule.
      expect(
        await outcome(
          layouts.saveLayout(coach, ws, { spaces: [{ id: A, parent_id: N, sort_order: 0 }] }),
        ),
      ).toBe('ok');
      expect(await parentOf(A)).toBe(N);
    });

    it('a section emptied by deleting what was inside it can go inside another section', async () => {
      const X = await make('X', 'section', null);
      const S = await make('S', 'section', X);
      const C = await make('C2', 'chat', S);
      await cohorts.archive(coach, C);
      await cohorts.archive(coach, S);
      const M = await make('M', 'section', null);
      // X holds no live space: after the move the live layout is M > X, 2 levels.
      expect(
        await outcome(
          layouts.saveLayout(coach, ws, { spaces: [{ id: X, parent_id: M, sort_order: 0 }] }),
        ),
      ).toBe('ok');
      expect(await parentOf(X)).toBe(M);
    });
  },
);
