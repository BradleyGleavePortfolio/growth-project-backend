import { randomUUID } from 'crypto';
import { PrismaService } from '../../src/prisma.service';
import { TimelineService } from '../../src/timeline/timeline.service';
import { TimelineService as MainService } from './zz-timeline-main';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
describe('speed', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  afterAll(() => prisma.$disconnect());
  it('main against this change', async () => {
    const who = Array.from({ length: 20 }, () => randomUUID());
    for (const id of who) {
      await prisma.user.create({ data: { id, supabase_id: id, email: `${id}@example.test`, name: 'Live', role: 'student' } });
    }
    await prisma.$executeRawUnsafe(
      `INSERT INTO "WeightLog" ("id","user_id","date","weight_lbs","logged_at")
       SELECT gen_random_uuid()::text, u, (now()::date - (1 + g % 360)), 180 + (g % 9), now() - ((1 + g % 360) || ' days')::interval + ((g / 360) || ' hours')::interval
       FROM unnest($1::text[]) u, generate_series(0, 1499) g`, who);
    await prisma.$executeRawUnsafe(
      `INSERT INTO "ClientSignal" ("id","user_id","signal_type","value","recorded_at")
       SELECT gen_random_uuid()::text, u, (CASE g % 3 WHEN 0 THEN 'checkin_streak' WHEN 1 THEN 'finance_milestone' ELSE 'checkin_miss' END)::"PtmSignalType", 7, now() - ((1 + g * 0.7) || ' days')::interval
       FROM unnest($1::text[]) u, generate_series(0, 499) g`, who);
    await prisma.$executeRawUnsafe('ANALYZE "WeightLog"');
    await prisma.$executeRawUnsafe('ANALYZE "ClientSignal"');
    const main = new MainService(prisma);
    const now = new TimelineService(prisma);
    const lanes = ['body' as const, 'win' as const, 'friction' as const];
    for (const limit of [20, 50]) {
      const marks: Record<string, [string | undefined, string | undefined]> = { 'page 1': [undefined, undefined] };
      let a: string | null | undefined; let b: string | null | undefined;
      for (let p = 2; p <= 30; p++) {
        a = (await main.getTimeline(who[3], { sinceDays: 365, lanes, limit, cursor: a ?? undefined })).nextCursor;
        b = (await now.getTimeline(who[3], { sinceDays: 365, lanes, limit, cursor: b ?? undefined })).nextCursor;
        if ([2, 10, 30].includes(p)) marks[`page ${p}`] = [a ?? undefined, b ?? undefined];
      }
      for (const [name, [ca, cb]] of Object.entries(marks)) {
        const ms: [number[], number[]] = [[], []];
        for (let i = 0; i < 120; i++) {
          for (const [k, service, cursor] of [[0, main, ca], [1, now, cb]] as const) {
            const t = process.hrtime.bigint();
            await service.getTimeline(who[3], { sinceDays: 365, lanes, limit, cursor });
            ms[k].push(Number(process.hrtime.bigint() - t) / 1e6);
          }
        }
        const mid = (list: number[]) => [...list].sort((x, y) => x - y)[60].toFixed(2);
        console.log(`SPEED limit ${limit} ${name}: main ${mid(ms[0])} ms, now ${mid(ms[1])} ms`);
      }
    }
    const plan = await prisma.$queryRawUnsafe<{ 'QUERY PLAN': string }[]>(
      `EXPLAIN ANALYZE SELECT * FROM "WeightLog" WHERE "user_id" = $1 AND "date" >= now()::date - 365 AND "date" <= now()::date - 100
       AND ("date" < now()::date - 100 OR "logged_at" < now() - interval '100 days' OR ("logged_at" = now() AND "id" <= 'x'))
       ORDER BY "date" DESC, "logged_at" DESC, "id" DESC LIMIT 200`, who[3]);
    console.log('SPEED plan ' + plan.map((r) => r['QUERY PLAN'].trim()).join(' / '));
  }, 120000);
});
