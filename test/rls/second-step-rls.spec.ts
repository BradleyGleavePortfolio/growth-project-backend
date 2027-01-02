import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Prisma, PrismaClient } from '@prisma/client';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

// TWO-STEP-BE on a live database: "User"."second_step_on" is false for everybody, a signed-in person cannot write it at the
// row layer, and the migration goes down and up again. Made-up people only.

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('second-step-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
const DIR = join(__dirname, '..', '..', 'prisma', 'migrations', '20270502017100_second_step');
const statements = (file: string) =>
  readFileSync(join(DIR, file), 'utf8')
    .replace(/^--.*$/gm, '')
    .split(/;\s*$/m)
    .map((s) => s.trim())
    .filter((s) => s && !/^(BEGIN|COMMIT)$/i.test(s));

(DB_URL ? describe : describe.skip)('"User"."second_step_on"', () => {
  const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  const id = randomUUID();

  beforeAll(async () => {
    await prisma.$executeRaw`INSERT INTO "User" ("id", "supabase_id", "email", "name", "role")
      VALUES (${id}, ${randomUUID()}, ${`second-step-${id}`}, 'RLS user', 'coach'::"Role")`;
  });
  afterAll(async () => {
    await prisma.$executeRaw`DELETE FROM "User" WHERE "id" = ${id}`;
    await prisma.$disconnect();
  });

  it('is false for a row that does not name it', async () => {
    const row = await prisma.user.findUniqueOrThrow({ where: { id } });
    expect(row.second_step_on).toBe(false);
  });

  it('cannot be written by a signed-in person, on their own row either', async () => {
    const attempt = prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
      await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_id', $1, true)`, id);
      return tx.$executeRaw`UPDATE "User" SET "second_step_on" = true WHERE "id" = ${id}`;
    });
    await expect(attempt).rejects.toMatchObject({ meta: { code: '42501' } });
  });

  it('goes down and up again (rolled back)', async () => {
    const has = (tx: Prisma.TransactionClient) =>
      tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS "n" FROM information_schema.columns
        WHERE "table_schema" = 'public' AND "table_name" = 'User' AND "column_name" = 'second_step_on'`.then(
        (r) => r[0].n,
      );
    const seen: number[] = [];
    const undone = new Error('roll back');
    await expect(
      prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        for (const s of statements('down.sql')) await tx.$executeRawUnsafe(s);
        seen.push(await has(tx));
        for (const s of statements('migration.sql')) await tx.$executeRawUnsafe(s);
        seen.push(await has(tx));
        throw undone;
      }),
    ).rejects.toBe(undone);
    expect(seen).toEqual([0, 1]);
  });
});
