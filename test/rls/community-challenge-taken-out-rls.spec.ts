// CHALLENGE-STAY-BE, live on the replayed migration chain (20270502015800): a person whom the coach took out of a
// challenge cannot write themselves back in past the server. The row rules of community_challenge_participations, for a
// signed-in person who asks the database directly: the client who is out, another client of the space, the coach.
import { randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';
import { insertLiveUsers } from '../community/_support/community-live-seed';
import type { PrismaService } from '../../src/prisma.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error(
    'community-challenge-taken-out-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.',
  );
}
const DENIED = '42501';

(DB_URL ? describe : describe.skip)(
  'CHALLENGE-STAY-BE: the row of a person taken out (live)',
  () => {
    const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
    const [coach, out, inside] = [randomUUID(), randomUUID(), randomUUID()];
    const [ws, challenge] = [randomUUID(), randomUUID()];

    /** One statement as this signed-in person: how many rows it touched, or the refusal. */
    const as = async (who: string, sql: string, ...values: unknown[]): Promise<number | string> => {
      try {
        return await prisma.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`SET LOCAL ROLE authenticated`);
          await tx.$executeRawUnsafe(
            `SELECT set_config('request.jwt.claims', $1, true)`,
            JSON.stringify({ sub: who, role: 'authenticated' }),
          );
          await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_id', $1, true)`, who);
          await tx.$executeRawUnsafe(
            `SELECT set_config('app.current_user_role', $1, true)`,
            who === coach ? 'coach' : 'student',
          );
          return sql.startsWith('SELECT')
            ? (await tx.$queryRawUnsafe<unknown[]>(sql, ...values)).length
            : tx.$executeRawUnsafe(sql, ...values);
        });
      } catch (err) {
        return new RegExp(DENIED).exec(JSON.stringify(err) + String(err))?.[0] ?? String(err);
      }
    };
    const T = '"community_challenge_participations"';

    beforeAll(async () => {
      await insertLiveUsers(stub<PrismaService>(prisma), [
        [coach, 'coach', 'Sam Harlow', null],
        [out, 'student', 'Ana Lindqvist', coach],
        [inside, 'student', 'Kim Ostrom', coach],
      ]);
      await prisma.communityWorkspace.create({
        data: { id: ws, coach_id: coach, name: 'WS', slug: `ws-${ws.slice(0, 8)}` },
      });
      await prisma.communityCohort.create({
        data: { workspace_id: ws, name: 'Everyone', visibility: 'clients', status: 'active' },
      });
      await prisma.communityChallenge.create({
        data: {
          id: challenge,
          workspace_id: ws,
          created_by_id: coach,
          title: '12 sessions',
          status: 'active',
        },
      });
    });
    beforeEach(async () => {
      await prisma.communityChallengeParticipation.deleteMany({
        where: { challenge_id: challenge },
      });
      await prisma.communityChallengeParticipation.createMany({
        data: [out, inside].map((user_id) => ({
          workspace_id: ws,
          challenge_id: challenge,
          user_id,
          progress_value: 7,
          ...(user_id === out ? { removed_at: new Date(), removed_by_id: coach } : {}),
        })),
      });
    });
    afterAll(async () => {
      await prisma.communityWorkspace.deleteMany({ where: { id: ws } });
      await prisma.user.deleteMany({ where: { id: { in: [out, inside] } } });
      await prisma.user.deleteMany({ where: { id: coach } });
      await prisma.$disconnect();
    });

    it('the person who is out finds no row to read, change or remove, and cannot make a new one', async () => {
      expect(await as(out, `SELECT 1 FROM ${T}`)).toBe(0);
      expect(await as(out, `UPDATE ${T} SET "removed_at" = NULL, "removed_by_id" = NULL`)).toBe(0);
      expect(await as(out, `UPDATE ${T} SET "progress_value" = 99`)).toBe(0);
      expect(await as(out, `DELETE FROM ${T}`)).toBe(0);
      const again = await as(
        out,
        `INSERT INTO ${T} ("id", "workspace_id", "challenge_id", "user_id", "updated_at")
       VALUES (gen_random_uuid(), $1::uuid, $2::uuid, $3, now())`,
        ws,
        challenge,
        out,
      );
      expect(String(again)).toMatch(/23505|42501/);
      const row = await prisma.communityChallengeParticipation.findUniqueOrThrow({
        where: { challenge_id_user_id: { challenge_id: challenge, user_id: out } },
      });
      expect(row).toMatchObject({ removed_by_id: coach, removed_at: expect.any(Date) });
    });

    it('everybody else reads what they read before: a member their own row, the coach all', async () => {
      expect(await as(inside, `SELECT 1 FROM ${T}`)).toBe(1);
      expect(await as(coach, `SELECT 1 FROM ${T} WHERE "challenge_id" = $1::uuid`, challenge)).toBe(
        2,
      );
    });

    it('nobody but the server takes a person out or lets them back in', async () => {
      expect(await as(inside, `UPDATE ${T} SET "removed_at" = now()`)).toBe(DENIED);
      expect(await as(inside, `UPDATE ${T} SET "removed_by_id" = $1`, coach)).toBe(DENIED);
      expect(await as(coach, `UPDATE ${T} SET "removed_at" = NULL`)).toBe(0);
    });
  },
);
