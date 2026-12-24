/** Throwaway, never committed: a full calendar, live. */
import { randomUUID } from 'crypto';
import { PrismaService } from '../../src/prisma.service';
import { iso, openScheduling, plus } from '../utils/coach-booking-world';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
const say: string[] = [];
it('a coach with a full year', async () => {
  const prisma = new PrismaService({ datasources: { db: { url: liveTestDatabaseUrl() } }, log: [{ emit: 'event', level: 'query' }] });
  let q = 0;
  Reflect.apply(prisma.$on, prisma, ['query', () => void (q += 1)]);
  const [sam, jordan, kind] = [randomUUID(), randomUUID(), randomUUID()];
  const user = (id: string, name: string, coach_id: string | null) =>
    prisma.user.create({ data: { id, supabase_id: id, email: `${id}@example.test`, name, role: coach_id ? 'student' : 'coach', coach_id } });
  await user(sam, 'Sam', null);
  await user(jordan, 'Jordan', sam);
  await prisma.sessionType.create({ data: { id: kind, coach_id: sam, name: 'Strength', duration_minutes: 60 } });
  await prisma.coachAvailability.createMany({ data: [0, 1, 2, 3, 4, 5, 6].flatMap((day_of_week) => [6, 13].map((h) => ({ coach_id: sam, day_of_week, start_minute: h * 60, end_minute: (h + 6) * 60 }))) });
  const first = new Date(Math.floor(Date.now() / 86_400_000) * 86_400_000 + 2.75 * 86_400_000);
  // Eight sessions a day for a year, 30 minutes each, on the half hours after the hour.
  await prisma.coachingSession.createMany({ data: Array.from({ length: 365 * 8 }, (_, i) => { const s = plus(first, Math.floor(i / 8) * 1440 + 75 + (i % 8) * 40); return { coach_id: sam, client_id: jordan, session_type_id: kind, status: 'scheduled' as const, title: 'S', start_at: s, end_at: plus(s, 30) }; }) });
  await prisma.coachAvailabilityOverride.createMany({ data: Array.from({ length: 400 }, (_, i) => ({ coach_id: sam, date: new Date(iso(plus(first, i * 1440)).slice(0, 10)), kind: 'block', start_minute: 1380, end_minute: 1410 })) });
  const server = await openScheduling(prisma, (id) => prisma.user.findUnique({ where: { id } }), []);
  for (const count of ['1', '12', '52', '52', '52']) {
    q = 0;
    const t = Date.now();
    const { status, body } = await server.look({ client_id: jordan, session_type_id: kind, start_at: iso(first), count }, sam);
    say.push(`count ${count}: ${status}, ${body.dates.length} dates, ${[...new Set(body.dates.map((d) => d.state))]}, ${q} statements, ${Date.now() - t} ms`);
  }
  for (const bad of ['%00', 'a%00b']) {
    const r = await server.look(`client_id=${bad}&session_type_id=${kind}&start_at=${iso(first)}&count=1`, sam);
    say.push(`client_id ${bad}: ${r.status}`);
  }
  await server.close();
  await prisma.$disconnect();
  process.stdout.write(`\nSAY ${say.join('\nSAY ')}\n`);
}, 60_000);
