/* LO round 1 speed test for NEEDS-ANSWER-BE: one coach, 100 clients of 5,000 messages, and a second coach beside. Not for merge. */
import { randomUUID } from 'crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import { unansweredByClient } from '../../src/messaging/unanswered';
import type { PrismaService } from '../../src/prisma.service';
import { cast } from '../engagement/_fake-db';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
const CLIENTS = 100;
const EACH = 5000;

(DB_URL ? describe : describe.skip)('LO speed', () => {
  const db = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  const coaches = [randomUUID(), randomUUID()];
  const rosters: string[][] = [[], []];
  const lines: string[] = [];
  afterAll(async () => {
    console.log(`LO speed\n${lines.join('\n')}`);
    await db.$disconnect();
  });

  const measure = async (name: string, ids = rosters[0], prisma = cast<PrismaService>(db), times = 30) => {
    const took: number[] = [];
    let keys = 0;
    for (let i = 0; i < times; i += 1) {
      const t = performance.now();
      keys = Object.keys(await unansweredByClient(prisma, coaches[0], ids)).length;
      took.push(performance.now() - t);
    }
    const sorted = [...took].sort((a, b) => a - b);
    lines.push(
      `${name}: ${keys} wait; first ${took[0].toFixed(1)} ms, median ${sorted[Math.floor(times / 2)].toFixed(1)} ms, slowest ${sorted[times - 1].toFixed(1)} ms`,
    );
    return { keys, median: sorted[Math.floor(times / 2)] };
  };
  const plan = async (name: string) => {
    const spy = {
      userBlock: db.userBlock,
      $queryRaw: async (sql: Prisma.Sql) => {
        const rows = await db.$queryRaw<Array<Record<string, string>>>(
          Prisma.sql`EXPLAIN (ANALYZE, BUFFERS, COSTS OFF) ${sql}`,
        );
        lines.push(`PLAN ${name}\n${rows.map((r) => r['QUERY PLAN']).join('\n')}`);
        return [];
      },
    };
    await unansweredByClient(cast<PrismaService>(spy), coaches[0], rosters[0]);
  };

  it('builds the chats', async () => {
    for (const c of coaches)
      await db.user.create({ data: { id: c, supabase_id: c, email: `los-${c}`, name: 'Coach', role: 'coach' } });
    for (const [k, c] of coaches.entries()) {
      for (let i = 0; i < CLIENTS; i += 1) rosters[k].push(randomUUID());
      await db.user.createMany({
        data: rosters[k].map((id) => ({ id, supabase_id: id, email: `los-${id}`, name: 'Client', role: 'student' as const, coach_id: c })),
      });
      // A normal talk: two of the client, one of the coach, a message every hour; every third client's last word waits.
      await db.$executeRaw`
        INSERT INTO "CoachMessage" ("id", "coach_id", "client_id", "sender_id", "body", "created_at", "read_at")
        SELECT gen_random_uuid()::text, ${c}, u."id", CASE WHEN g % 3 = u.n % 3 THEN ${c} ELSE u."id" END,
               repeat('word ', 12), TIMESTAMP '2026-05-01' + g * interval '1 hour' + u.n * interval '1 second',
               CASE WHEN g < ${EACH - 4} THEN TIMESTAMP '2026-12-20' END
          FROM (SELECT x AS "id", n FROM unnest(${rosters[k]}::text[]) WITH ORDINALITY AS t(x, n)) u,
               generate_series(1, ${EACH}::int) g`;
    }
    expect(await db.coachMessage.count()).toBe(2 * CLIENTS * EACH);
  }, 600_000);

  it('a normal talk', async () => {
    await measure('normal, no statistics yet');
    await plan('normal, no statistics yet');
    await db.$executeRawUnsafe('VACUUM (PARALLEL 0, ANALYZE) "CoachMessage"');
    await db.$executeRawUnsafe('ANALYZE "User"');
    const { median } = await measure('normal, statistics');
    await plan('normal, statistics');
    await measure('normal, statistics, one client (the answer of Done)', rosters[0].slice(0, 1));
    await db.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe('SET LOCAL plan_cache_mode = force_generic_plan');
        await measure('normal, statistics, generic plan forced', rosters[0], cast<PrismaService>(tx));
      },
      { timeout: 120_000 },
    );
    expect(median).toBeLessThan(250);
  }, 300_000);

  it('a coach who sends a broadcast copy to everyone, 300 since the last own answer', async () => {
    const words = { body: 'To everyone', segment: {} };
    const at = new Date('2027-01-10T00:00:00Z');
    const run = await db.coachBroadcast.create({
      data: { coach_id: coaches[0], timezone: 'UTC', ...words, runs: { create: { run_key: 'x', scheduled_for: at, ...words } } },
      select: { id: true, runs: { select: { id: true } } },
    });
    for (let g = 0; g < 300; g += 1) {
      const runId =
        g === 0
          ? run.runs[0].id
          : (
              await db.coachBroadcastRun.create({
                data: { broadcast_id: run.id, run_key: `x${g}`, scheduled_for: at, ...words },
                select: { id: true },
              })
            ).id;
      await db.$executeRaw`
        WITH m AS (
          INSERT INTO "CoachMessage" ("id", "coach_id", "client_id", "sender_id", "body", "created_at")
          SELECT gen_random_uuid()::text, ${coaches[0]}, x, ${coaches[0]}, 'To everyone', TIMESTAMP '2027-01-10' + ${g}::int * interval '1 day'
            FROM unnest(${rosters[0]}::text[]) x
          RETURNING "id", "client_id")
        INSERT INTO "coach_broadcast_deliveries" ("id", "run_id", "broadcast_id", "recipient_id", "message_id", "status", "updated_at")
        SELECT gen_random_uuid()::text, ${runId}, ${run.id}, m."client_id", m."id", 'delivered', now() FROM m`;
    }
    await db.$executeRawUnsafe('ANALYZE "CoachMessage"');
    await db.$executeRawUnsafe('ANALYZE "coach_broadcast_deliveries"');
    await measure('300 broadcast copies on top');
    await plan('300 broadcast copies on top');
  }, 300_000);

  it('nobody ever answered: every message of the clients waits', async () => {
    await db.$executeRaw`UPDATE "CoachMessage" SET "automated_by" = 'coach_welcome' WHERE "coach_id" = ${coaches[0]} AND "sender_id" = ${coaches[0]}`;
    await db.$executeRawUnsafe('VACUUM (PARALLEL 0, ANALYZE) "CoachMessage"');
    await measure('nobody ever answered (333,000 wait)', rosters[0], cast<PrismaService>(db), 8);
  }, 300_000);
});
