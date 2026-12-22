import type { StatefulPrisma } from './stateful-prisma';

/**
 * STORE-LINKS-2-BE - the raw SQL of a tap on "turn off" in an email: the wait
 * limit, the account row read under a lock, the limit set back. The double has
 * no locks; test/rls/unsubscribe-during-deletion-rls.spec.ts has the real ones.
 * `sql` holds the statements in the order in which they ran.
 */
export function answerAccountLock(db: StatefulPrisma) {
  const sql: string[] = [];
  const keep = (parts: TemplateStringsArray) =>
    sql.push(parts.join('?').replace(/\s+/g, ' ').trim());
  const lockAccount = jest.fn(async (parts: TemplateStringsArray, id: string) => {
    keep(parts);
    return db.user.rows.filter((r: { id: string }) => r.id === id);
  });
  db.$executeRaw = async (parts: TemplateStringsArray) => {
    keep(parts);
    return 0;
  };
  db.$queryRaw = lockAccount;
  return { lockAccount, sql };
}
