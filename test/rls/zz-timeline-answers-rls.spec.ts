// Throwaway, never committed: real answers of the server before and after, for a replay through the pages of the store build.
import { randomUUID } from 'crypto';
import { PrismaService } from '../../src/prisma.service';
import { TimelineService } from '../../src/timeline/timeline.service';
import { OldTimelineService } from '../../src/timeline/zz-old-timeline.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const prisma = new PrismaService({ datasources: { db: { url: liveTestDatabaseUrl() } } });
afterAll(() => prisma.$disconnect());

it('records the answers', async () => {
  const now = new TimelineService(prisma);
  const old = new OldTimelineService(prisma);
  const DAY = 86_400_000;
  const today = new Date(new Date().toISOString().slice(0, 10)).getTime();
  const out: Record<string, unknown> = {};
  for (const [name, perDay] of [
    ['one', 1],
    ['three', 3],
  ] as const) {
    const id = randomUUID();
    await prisma.user.create({
      data: {
        id,
        supabase_id: id,
        email: `${id}@example.test`,
        name: 'Live person',
        role: 'student',
      },
    });
    await prisma.weightLog.createMany({
      data: Array.from({ length: 45 * perDay }, (_, i) => {
        const day = today - (1 + Math.floor(i / perDay)) * DAY;
        return {
          user_id: id,
          date: new Date(day),
          weight_lbs: 180 + (i % 5),
          logged_at: new Date(day + (7 + (i % perDay)) * 3_600_000),
        };
      }),
    });
    await prisma.clientSignal.createMany({
      data: [3, 9, 20, 21].map((n) => ({
        user_id: id,
        signal_type: 'checkin_miss' as const,
        value: 1,
        recorded_at: new Date(today - n * DAY + 9 * 3_600_000),
      })),
    });
    const ask = (s: TimelineService | OldTimelineService, cursor?: string) =>
      s.getTimeline(id, { sinceDays: 365, lanes: ['body', 'win', 'friction'], cursor, limit: 20 });
    // Every cursor either server gives, answered by both: the replay may change the server between any two pages.
    const answers: Record<string, Record<string, unknown>> = { now: {}, old: {} };
    const todo: string[] = [''];
    const seen = new Set<string>();
    while (todo.length) {
      const c = todo.shift() as string;
      if (seen.has(c)) continue;
      seen.add(c);
      if (seen.size > 200) throw new Error('no end');
      for (const [k, s] of [
        ['now', now],
        ['old', old],
      ] as const) {
        const a = await ask(s, c || undefined);
        answers[k][c] = a;
        if (a.nextCursor) todo.push(a.nextCursor);
      }
    }
    out[name] = { rows: 45 * perDay + 4, answers };
  }
  const text = Buffer.from(JSON.stringify(out)).toString('base64');
  const parts = text.match(/.{1,3000}/g) ?? [];
  process.stdout.write(
    `\n${parts.map((p, i) => `ANSWERS ${i} ${p}`).join('\n')}\nANSWERSEND ${parts.length}\n`,
  );
  expect(parts.length).toBeGreaterThan(0);
});
