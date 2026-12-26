import { randomUUID } from 'crypto';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../src/prisma.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
(DB_URL ? describe : describe.skip)('throwaway: the CHECK, clause by clause', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  afterAll(() => prisma.$disconnect());
  const clauses = {
    there: '"allergens" IS NOT NULL',
    declared: '"allergens_declared"',
    part: '"allergens_may_contain" <@ "allergens"',
    nine: `"allergens" <@ ARRAY['peanuts','tree_nuts','dairy','eggs','fish','shellfish','soy','sesame','gluten']::text[]`,
  };
  const rows: Record<string, [string, string, string]> = {
    part: `ARRAY[]::text[]|ARRAY['peanuts','tree_nuts']|true`.split('|') as [
      string,
      string,
      string,
    ],
    nine: [`ARRAY['gluten','Tree Nuts']`, `ARRAY[]::text[]`, 'true'],
    declared: [`ARRAY['gluten']`, `ARRAY[]::text[]`, 'false'],
    there: ['NULL', `ARRAY[]::text[]`, 'true'],
    'an empty place in the list': [`ARRAY['soy',NULL]::text[]`, `ARRAY[]::text[]`, 'true'],
    'an empty place in may': [`ARRAY['soy']`, `ARRAY[NULL]::text[]`, 'true'],
    capitals: [`ARRAY['SOY']`, `ARRAY[]::text[]`, 'true'],
    'one list in one word': [`ARRAY['soy,dairy']`, `ARRAY[]::text[]`, 'true'],
    'good: nothing at all': [`ARRAY[]::text[]`, `ARRAY[]::text[]`, 'true'],
    'good: all nine, all may': [
      `ARRAY['peanuts','tree_nuts','dairy','eggs','fish','shellfish','soy','sesame','gluten']`,
      `ARRAY['gluten','sesame','soy','shellfish','fish','eggs','dairy','tree_nuts','peanuts']`,
      'true',
    ],
    'good: one twice': [`ARRAY['soy','soy']`, `ARRAY['soy']`, 'true'],
  };
  const put = async (
    tx: Prisma.TransactionClient,
    row: [string, string, string],
    key: string,
    by: string,
  ) => {
    await tx.$executeRawUnsafe('SAVEPOINT s');
    const id = randomUUID();
    try {
      await tx.$executeRawUnsafe(`INSERT INTO "Recipe" ("id","title","prep_time_min","cook_time_min","servings","calories",
        "protein","carbs","fat","library_key","created_by_id","allergens","allergens_may_contain","allergens_declared","updated_at")
        VALUES ('${id}','T',1,1,1,1,1,1,1,${key},${by},${row[0]},${row[1]},${row[2]},CURRENT_TIMESTAMP)`);
      return true;
    } catch {
      await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT s');
      return false;
    }
  };
  const taken = async (without?: keyof typeof clauses) => {
    let out: string[] = [];
    await prisma
      .$transaction(
        async (tx) => {
          if (without) {
            const rest = Object.entries(clauses)
              .filter(([k]) => k !== without)
              .map(([, c]) => c);
            await tx.$executeRawUnsafe(`ALTER TABLE "Recipe" DROP CONSTRAINT "Recipe_library_allergens",
            ADD CONSTRAINT "Recipe_library_allergens" CHECK ("library_key" IS NULL OR (${rest.join(' AND ')}))`);
          }
          for (const [name, row] of Object.entries(rows))
            if (await put(tx, row, `'zz/${randomUUID()}'`, 'NULL')) out.push(name);
          throw new Error('back');
        },
        { timeout: 30000 },
      )
      .catch((e) => {
        if (!/back/.test(String(e))) throw e;
      });
    return out.sort();
  };
  const good = Object.keys(rows)
    .filter((k) => k.startsWith('good'))
    .sort();
  it('whole: only the good ones', async () => expect(await taken()).toEqual(good));
  it.each(Object.keys(clauses) as Array<keyof typeof clauses>)(
    'without "%s" its own bad row stands',
    async (c) => {
      const t = await taken(c);
      console.log(`WITHOUT ${c}: ${t.filter((n) => !n.startsWith('good')).join(' | ')}`);
      expect(t).toContain(c);
      for (const other of Object.keys(clauses).filter((k) => k !== c))
        expect(t).not.toContain(other);
    },
  );
  it('a table that holds odd recipes of persons takes the CHECK', async () => {
    const id = randomUUID();
    await prisma.user.create({
      data: { id, supabase_id: id, email: `zz-${id}@example.com`, name: 'Z', role: 'coach' },
    });
    await prisma
      .$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(
            'ALTER TABLE "Recipe" DROP CONSTRAINT "Recipe_library_allergens"',
          );
          for (const row of Object.values(rows))
            if (row[1] !== 'NULL') expect(await put(tx, row, 'NULL', `'${id}'`)).toBe(true);
          await tx.$executeRawUnsafe(
            `ALTER TABLE "Recipe" ADD CONSTRAINT "Recipe_library_allergens" CHECK ("library_key" IS NULL OR (${Object.values(clauses).join(' AND ')}))`,
          );
          const [c] = await tx.$queryRawUnsafe<Array<{ ok: boolean; def: string }>>(
            `SELECT convalidated AS ok, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'Recipe_library_allergens'`,
          );
          console.log(`CONSTRAINT ${c.ok} ${c.def}`);
          expect(c.ok).toBe(true);
          throw new Error('back');
        },
        { timeout: 30000 },
      )
      .catch((e) => {
        if (!/back/.test(String(e))) throw e;
      });
  });
});
