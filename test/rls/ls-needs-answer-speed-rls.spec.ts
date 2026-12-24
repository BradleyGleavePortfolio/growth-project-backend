import { randomUUID } from 'crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import { unansweredByClient } from '../../src/messaging/unanswered';
import { PrismaService } from '../../src/prisma.service';
import { cast } from '../engagement/_fake-db';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

/** LS seat: 100 clients of 5,000 messages each, three kinds of coach, beside each other in one table. */
describe('LS speed', () => {
  const db = new PrismaClient({ datasources: { db: { url: liveTestDatabaseUrl({ required: true }) } } });
  const prisma = cast<PrismaService>(db);
  afterAll(() => db.$disconnect());
  const coaches: Record<string, { id: string; clients: string[] }> = {};

  const fill = async (kind: 'normal' | 'never' | 'automatic') => {
    const id = randomUUID();
    await db.user.create({ data: { id, supabase_id: id, email: `s-${id}`, name: 'C', role: 'coach' } });
    const clients = Array.from({ length: 100 }, () => randomUUID());
    await db.user.createMany({ data: clients.map((c) => ({ id: c, supabase_id: c, email: `s-${c}`, name: 'K', role: 'student' as const, coach_id: id })) });
    // normal: they take turns, and every second client wrote last. never: only the client writes.
    // automatic: a person answered 400 messages ago; since then a package's messages and two words of the client.
    const sender = {
      normal: Prisma.sql`CASE WHEN (n + k.o) % 2 = 0 THEN ${id} ELSE k.id END`,
      never: Prisma.sql`k.id`,
      automatic: Prisma.sql`CASE WHEN n IN (4000, 4999) THEN k.id ELSE ${id} END`,
    }[kind];
    const auto = kind === 'automatic' ? Prisma.sql`CASE WHEN n > 4600 AND n <> 4999 THEN 'package_message' END` : Prisma.sql`NULL::text`;
    await db.$executeRaw(Prisma.sql`
      INSERT INTO "CoachMessage" ("id", "coach_id", "client_id", "sender_id", "body", "created_at", "read_at", "automated_by")
      SELECT gen_random_uuid()::text, ${id}, k.id, ${sender}, repeat('word ', 20),
             '2026-01-01'::timestamp + (n * interval '1 hour') + (k.o * interval '1 second'), now() AT TIME ZONE 'UTC', ${auto}
        FROM generate_series(1, 5000) n CROSS JOIN unnest(${clients}::text[]) WITH ORDINALITY AS k(id, o)`);
    coaches[kind] = { id, clients };
  };

  const time = async (label: string) => {
    for (const [kind, { id, clients }] of Object.entries(coaches)) {
      const ms: number[] = [];
      let keys = 0;
      for (let i = 0; i < 20; i += 1) {
        const t = process.hrtime.bigint();
        keys = Object.keys(await unansweredByClient(prisma, id, clients)).length;
        ms.push(Number(process.hrtime.bigint() - t) / 1e6);
      }
      const [first, ...rest] = ms;
      const sorted = [...rest].sort((a, b) => a - b);
      console.log(`SPEED ${label} ${kind}: keys ${keys} first ${first.toFixed(1)} median ${sorted[9].toFixed(1)} slowest ${sorted[18].toFixed(1)} ms`);
    }
  };

  it('100 clients of 5,000 messages', async () => {
    await db.$executeRaw`ALTER TABLE "CoachMessage" SET (autovacuum_enabled = false)`;
    for (const kind of ['normal', 'never', 'automatic'] as const) await fill(kind);
    await time('no statistics');
    await db.$executeRawUnsafe('ANALYZE');
    await time('statistics');
    for (const [kind, { id, clients }] of Object.entries(coaches)) {
      const asked = cast<PrismaService>({
        userBlock: db.userBlock,
        $queryRaw: async (sql: Prisma.Sql) => {
          const plan = await db.$queryRaw<Array<Record<string, string>>>(Prisma.sql`EXPLAIN (ANALYZE, BUFFERS, COSTS OFF) ${sql}`);
          console.log(`PLAN ${kind}\n${plan.map((r) => r['QUERY PLAN']).join('\n')}`);
          return [];
        },
      });
      await unansweredByClient(asked, id, clients);
    }
  }, 900_000);
});
