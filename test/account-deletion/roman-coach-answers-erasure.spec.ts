// COACH-ROMAN-CLIENT-BE, point h: a client's account deletion names the coach's answers about that client in its
// result list, right after the coach briefs. The statement itself runs on Postgres in
// test/rls/roman-coach-answers-rls.spec.ts.
import type { Prisma } from '@prisma/client';
import { executeErasureManifest } from '../../src/account-deletion/account-deletion.manifest';

function stub<T>(value: unknown): T {
  return value as T;
}

it("a client's account deletion blanks what Roman told a coach about them, in the step of the coach briefs", async () => {
  const run: { sql: string; values: unknown[] }[] = [];
  const none = {
    deleteMany: async () => ({ count: 0 }),
    updateMany: async () => ({ count: 0 }),
    findMany: async () => [],
  };
  const tx = stub<Prisma.TransactionClient>(
    new Proxy(
      {
        $executeRaw: async (sql: readonly string[], ...values: unknown[]) => {
          run.push({ sql: sql.join('?').replace(/\s+/g, ' ').trim(), values });
          return sql.join('').includes('"RomanMessage"') ? 2 : 0;
        },
        $queryRaw: async () => [{ present: false }],
      },
      { get: (own, name) => (name in own ? Reflect.get(own, name) : none) },
    ),
  );
  const results = await executeErasureManifest(tx, {
    userId: 'client-1',
    email: 'client-1@example.test',
    tombstoneEmail: 'deleted+client-1@tombstone.invalid',
    now: new Date('2026-12-24T12:00:00Z'),
  });
  const at = results.findIndex((r) => r.model === 'CoachBrief' && r.field === 'brief_context');
  expect(results[at + 1]).toEqual({
    model: 'RomanMessage',
    field: 'copilot',
    op: 'update',
    count: 2,
  });
  expect(run.filter((r) => r.sql.includes('"RomanMessage"'))).toEqual([
    {
      sql: `UPDATE "RomanMessage" SET "content" = ?, "copilot" = NULL WHERE "copilot" -> 'about' @> to_jsonb(?::text)`,
      values: ['This answer was about a client whose account is deleted.', 'client-1'],
    },
  ]);
});
