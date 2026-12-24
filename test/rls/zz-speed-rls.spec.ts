// Throwaway, on a ci/dup branch only: one question for 45 clients of 1,000 messages each.
import { randomUUID } from 'crypto';
import { writeFileSync } from 'fs';
import { Prisma, PrismaClient } from '@prisma/client';
import { unansweredByClient } from '../../src/messaging/unanswered';

const db = new PrismaClient({ datasources: { db: { url: process.env.TEST_DATABASE_URL } } });
const out: string[] = [];
const say = (s: string) => out.push(s);

it('speed', async () => {
  const coaches = [randomUUID(), randomUUID()];
  const clients: string[][] = [[], []];
  for (const [c, coach] of coaches.entries()) {
    await db.user.create({ data: { id: coach, supabase_id: coach, email: `sp-${coach}`, name: 'C', role: 'coach' } });
    for (let i = 0; i < 45; i += 1) {
      const id = randomUUID();
      await db.user.create({ data: { id, supabase_id: id, email: `sp-${id}`, name: 'P', role: 'student', coach_id: coach } });
      clients[c].push(id);
    }
  }
  // Shape 1: a talk of 1,000 lines, the last one or two from the client. Shape 2 (coach 2): 1,000 lines of the client, never answered.
  await db.$executeRawUnsafe(
    `INSERT INTO "CoachMessage" ("id","coach_id","client_id","sender_id","body","created_at","read_at")
     SELECT gen_random_uuid()::text, u."coach_id", u."id", CASE WHEN g % 3 = 0 AND u."coach_id" = $1 THEN u."coach_id" ELSE u."id" END,
            repeat('word ', 20), timestamp '2026-12-20' - (1000 - g) * interval '31 minutes', timestamp '2026-12-21'
       FROM "User" u CROSS JOIN generate_series(1, 1000) g WHERE u."coach_id" = ANY($2::text[])`,
    coaches[0],
    coaches,
  );
  say(`messages: ${await db.coachMessage.count()}`);
  const time = async (coach: string, ids: string[], label: string) => {
    const ms: number[] = [];
    let n = 0;
    for (let i = 0; i < 21; i += 1) {
      const t = process.hrtime.bigint();
      n = Object.keys(await unansweredByClient(db as never, coach, ids)).length;
      ms.push(Number(process.hrtime.bigint() - t) / 1e6);
    }
    const rest = ms.slice(1).sort((a, b) => a - b);
    say(`TIME ${label}: ${n} wait; first ${ms[0].toFixed(1)} ms, then median ${rest[10].toFixed(1)}, slowest ${rest[19].toFixed(1)} of 20 (with the block question)`);
  };
  const explain = async (coach: string, ids: string[], label: string, change: (s: string) => string, plan: boolean) => {
    const spy = new Proxy(db, {
      get: (t, k) =>
        k === '$queryRaw'
          ? async (sql: Prisma.Sql) => {
              const rows = await db.$queryRawUnsafe<Array<Record<string, string>>>(`EXPLAIN (ANALYZE, BUFFERS) ${change(sql.text)}`, ...sql.values);
              const lines = rows.map((r) => Object.values(r)[0]);
              say(`PLAN ${label}: ${lines.filter((l) => /Execution Time|Planning Time/.test(l)).join(' ')}`);
              if (plan) lines.forEach((l) => say(`  ${l}`));
              return [];
            }
          : Reflect.get(t, k),
    });
    await unansweredByClient(spy as never, coach, ids);
  };
  const same = (s: string) => s;
  await time(coaches[0], clients[0], 'talk, before ANALYZE');
  await db.$executeRawUnsafe('ANALYZE');
  await time(coaches[0], clients[0], 'talk');
  await time(coaches[1], clients[1], 'never answered, 1,000 each');
  await explain(coaches[0], clients[0], 'talk', same, true);
  await explain(coaches[1], clients[1], 'never answered', same, false);
  await explain(coaches[0], clients[0], 'talk with = on the sender', (s) => s.replace('m."sender_id" IS NOT DISTINCT FROM u."id"', 'm."sender_id" = u."id"'), false);
  await explain(coaches[0], clients[0], 'talk without the upper bound', (s) => s.replace(`AND m."created_at" < 'infinity'`, ''), false);
  await explain(coaches[0], clients[0], 'talk with neither', (s) => s.replace('m."sender_id" IS NOT DISTINCT FROM u."id"', 'm."sender_id" = u."id"').replace(`AND m."created_at" < 'infinity'`, ''), true);
  writeFileSync('/tmp/rls-suites/speed.txt', `${out.join('\n')}\n`);
  await db.$disconnect();
}, 300_000);
