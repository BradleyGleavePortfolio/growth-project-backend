import type { StatefulPrisma } from './stateful-prisma';

/**
 * STORE-LINKS-2-BE - the raw SQL of a tap on "turn off" in an email: the wait
 * limit, then the account row read under a lock. The double has no locks;
 * test/rls/unsubscribe-during-deletion-rls.spec.ts has the real ones.
 */
export function answerAccountLock(db: StatefulPrisma) {
  const lockAccount = jest.fn(async (_sql: unknown, id: string) =>
    db.user.rows.filter((r: { id: string }) => r.id === id),
  );
  db.$executeRaw = async () => 0;
  db.$queryRaw = lockAccount;
  return lockAccount;
}
