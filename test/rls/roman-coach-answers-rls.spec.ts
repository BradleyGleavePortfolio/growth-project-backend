/**
 * COACH-ROMAN-CLIENT-BE, on real Postgres: a client's account deletion blanks what Roman told a coach about that client
 * (one id in the mark, or the id in the list of a question that names several), with the mark, and nothing else in the
 * chat. Runs the real manifest executor in one transaction. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { randomUUID } from 'crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import { executeErasureManifest } from '../../src/account-deletion/account-deletion.manifest';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('roman-coach-answers-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
jest.setTimeout(120_000);

const BLANK = 'This answer was about a client whose account is deleted.';

(DB_URL ? describe : describe.skip)("a deleted client in a coach's chat with Roman", () => {
  const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  const [coach, sarah, ben, chat] = Array.from({ length: 4 }, () => randomUUID());

  beforeAll(async () => {
    for (const [id, name, role] of [
      [coach, 'Cole Reed', 'coach'],
      [sarah, 'Sarah Kim', 'student'],
      [ben, 'Ben Ode', 'student'],
    ] as const) {
      await prisma.user.create({
        data: {
          id,
          supabase_id: id,
          email: `${id}@example.org`,
          name,
          role,
          coach_id: role === 'coach' ? null : coach,
        },
      });
    }
    await prisma.romanSession.create({
      data: { id: chat, user_id: coach, surface: 'coach', day_key: '2026-12-24' },
    });
    const said: [string, string, Prisma.InputJsonValue | undefined][] = [
      ['user', 'How is Sarah doing?', undefined],
      ['roman', 'Sarah did 5 of 7 workouts.', { about: sarah }],
      ['roman', `Ask first.\n\nSarah has not allowed AI help.`, { about: sarah, held: true }],
      ['roman', 'I look at one client at a time. Sarah or Ben first?', { about: [sarah, ben] }],
      ['roman', 'Ben has logged nothing.', { about: ben }],
      ['roman', 'Plan a deload.', undefined],
      ['roman', 'Keep going.', { question_id: sarah, sources: [], suggestion_id: null }],
    ];
    for (const [i, [role, content, copilot]] of said.entries()) {
      await prisma.romanMessage.create({
        data: {
          session_id: chat,
          user_id: coach,
          role: role === 'user' ? 'user' : 'roman',
          content,
          created_at: new Date(Date.UTC(2026, 11, 24, 10, 0, i)),
          ...(copilot === undefined ? {} : { copilot }),
        },
      });
    }
  });
  afterAll(async () => {
    await prisma.romanSession.deleteMany({ where: { id: chat } });
    await prisma.$disconnect();
  });

  it("blanks the answers about that client and their mark, and keeps the coach's words and every other answer", async () => {
    const results = await prisma.$transaction(
      (tx) =>
        executeErasureManifest(tx, {
          userId: sarah,
          email: `${sarah}@example.org`,
          tombstoneEmail: `deleted+${sarah}@tombstone.invalid`,
          now: new Date(),
        }),
      { timeout: 60_000 },
    );
    expect(results).toContainEqual({
      model: 'RomanMessage',
      field: 'copilot',
      op: 'update',
      count: 3,
    });
    const rows = await prisma.romanMessage.findMany({
      where: { session_id: chat },
      orderBy: { created_at: 'asc' },
      select: { content: true, copilot: true },
    });
    expect(rows).toEqual([
      { content: 'How is Sarah doing?', copilot: null },
      { content: BLANK, copilot: null },
      { content: BLANK, copilot: null },
      { content: BLANK, copilot: null },
      { content: 'Ben has logged nothing.', copilot: { about: ben } },
      { content: 'Plan a deload.', copilot: null },
      { content: 'Keep going.', copilot: { question_id: sarah, sources: [], suggestion_id: null } },
    ]);
  });
});
