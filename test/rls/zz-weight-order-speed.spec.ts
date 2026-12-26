// Throwaway: what the longer order costs. Never committed.
import { randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
(DB_URL ? describe : describe.skip)('speed of the order of weigh-ins', () => {
  const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  const ids = Array.from({ length: 50 }, () => randomUUID());
  afterAll(() => prisma.$disconnect());
  it('measures', async () => {
    for (const id of ids)
      await prisma.user.create({
        data: { id, supabase_id: id, email: `${id}@example.test`, name: 'Live person', role: 'student' },
      });
    await prisma.$executeRawUnsafe(
      `INSERT INTO "WeightLog" ("id","user_id","date","weight_lbs","logged_at")
       SELECT gen_random_uuid()::text, u, CURRENT_DATE - d, 150 + random() * 50, (CURRENT_DATE - d) + random() * interval '1 day'
         FROM unnest($1::text[]) u, generate_series(0, 3649) d, generate_series(1, 2) k ORDER BY random()`,
      ids,
    );
    await prisma.$executeRawUnsafe('ANALYZE "WeightLog"');
    const one = `"user_id" = '${ids[7]}'`;
    const all = `"user_id" IN (${ids.map((i) => `'${i}'`).join(',')})`;
    const old = (d: string) => `"date" ${d}`;
    const now = (d: string) => `"date" ${d}, "logged_at" ${d}, "id" ${d}`;
    const q: [string, (o: (d: string) => string) => string][] = [
      ['history 3650 days (7300 rows)', (o) => `WHERE ${one} AND "date" >= CURRENT_DATE - 3650 ORDER BY ${o('ASC')}`],
      ['history 30 days', (o) => `WHERE ${one} AND "date" >= CURRENT_DATE - 30 ORDER BY ${o('ASC')}`],
      ['coach list, 90 days, page of 100', (o) => `WHERE ${one} AND "date" >= CURRENT_DATE - 90 ORDER BY ${o('DESC')} LIMIT 100`],
      ['last weight', (o) => `WHERE ${one} ORDER BY ${o('DESC')} LIMIT 1`],
      ['first weight', (o) => `WHERE ${one} ORDER BY ${o('ASC')} LIMIT 1`],
      ['3-day trend, 50 clients, 30 days', (o) => `WHERE ${all} AND "date" >= CURRENT_DATE - 30 ORDER BY "user_id" ASC, ${o('DESC')}`],
    ];
    const lines: string[] = [];
    for (const [name, sql] of q) {
      const med = async (o: (d: string) => string) => {
        const ms: number[] = [];
        let plan = '';
        for (let i = 0; i < 15; i++) {
          const rows = await prisma.$queryRawUnsafe<{ 'QUERY PLAN': string }[]>(
            `EXPLAIN (ANALYZE) SELECT * FROM "WeightLog" ${sql(o)}`,
          );
          const text = rows.map((r) => r['QUERY PLAN']);
          ms.push(Number(/Execution Time: ([\d.]+)/.exec(text.join('\n'))?.[1]));
          plan = text.filter((t) => /(Scan|Sort) /.test(t) && !/Method|Key/.test(t)).map((t) => t.replace(/\(.*/, '').trim()).join(' / ');
        }
        ms.sort((a, b) => a - b);
        return `${ms[7]} ms [${plan}]`;
      };
      lines.push(`SPEED ${name}: day alone ${await med(old)}; day, time, id ${await med(now)}`);
    }
    process.stdout.write(`\n${lines.join('\n')}\n`);
    await prisma.weightLog.deleteMany({ where: { user_id: { in: ids } } });
  }, 240_000);
});
