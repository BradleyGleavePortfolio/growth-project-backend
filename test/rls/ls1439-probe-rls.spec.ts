import { randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
(DB_URL ? describe : describe.skip)('probe', () => {
  it('where the digit goes', async () => {
    const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
    const [u, c] = [randomUUID(), randomUUID()];
    await prisma.user.create({ data: { id: u, supabase_id: u, email: `probe-${u}`, name: 'T', role: 'student' } });
    await prisma.wearableConnection.create({ data: { id: c, user_id: u, provider: 'APPLE_HEALTHKIT', external_account_id: c } });
    for (const [a, b] of [[1000, 1410], [1411, 2204], [2206, 3300]]) {
      const vs = Array.from({ length: b - a + 1 }, (_, i) => ((a + i) / 10) * 0.45359237);
      await prisma.wearableSample.createMany({
        data: vs.map((value, i) => ({
          user_id: u, connection_id: c, provider: 'APPLE_HEALTHKIT' as const, metric: 'BODY_WEIGHT_KG' as const,
          bucket: 'HEALTH_FITNESS' as const, unit: 'kg', value, start_at: new Date(i), end_at: new Date(i), dedup_key: `probe-${a}-${i}`,
        })),
      });
      const got = await prisma.wearableSample.findMany({ where: { user_id: u, dedup_key: { startsWith: `probe-${a}-` } }, orderBy: { start_at: 'asc' } });
      const raw = await prisma.$queryRaw<{ t: string }[]>`SELECT value::text AS t FROM "WearableSample" WHERE user_id = ${u} AND dedup_key LIKE ${`probe-${a}-%`} ORDER BY start_at`;
      const off = vs.map((v, i) => [v, got[i].value, raw[i].t] as const).filter(([v, g]) => v !== g);
      const wrote = vs.filter((v, i) => Number(raw[i].t) !== v).length;
      console.log(`PROBE ${a / 10}-${b / 10} lb: ${off.length} of ${vs.length} come back another number, ${wrote} already in the column; max off ${Math.max(0, ...off.map(([v, g]) => Math.abs(v - g)))}; ${JSON.stringify(off.slice(0, 3))}`);
    }
    await prisma.user.delete({ where: { id: u } });
    await prisma.$disconnect();
  });
});
