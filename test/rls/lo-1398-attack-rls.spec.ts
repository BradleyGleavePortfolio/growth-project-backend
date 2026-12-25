import { randomUUID } from 'crypto';
import type { AuditService, AuditWriteInput } from '../../src/audit/audit.service';
import type { BookingEmitter } from '../../src/notifications/emitters/booking.emitter';
import { PrismaService } from '../../src/prisma.service';
import { SchedulingProviderRegistry } from '../../src/scheduling/providers/scheduling-provider.registry';
import { SchedulingSessionLifecycleService } from '../../src/scheduling/scheduling-session-lifecycle.service';
import { fakeOf } from '../ai-egress/ai-egress.fakes';
import { iso, openScheduling, plus } from '../utils/coach-booking-world';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') throw new Error('lo attack: no TEST_DATABASE_URL');
const WEEK = 7 * 24 * 60;

(DB_URL ? describe : describe.skip)('attack, live', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const [sam, jordan, ana, strength] = Array.from({ length: 4 }, () => randomUUID());
  const audits: AuditWriteInput[] = [];
  const first = new Date(Math.floor(Date.now() / 86_400_000) * 86_400_000 + 2.5 * 86_400_000);
  const at = (week: number, minutes = 0) => plus(first, week * WEEK + minutes);
  let server: Awaited<ReturnType<typeof openScheduling>>;
  const user = (id: string, name: string, coach_id: string | null) =>
    prisma.user.create({
      data: { id, supabase_id: id, email: `${id}@example.test`, name, role: coach_id ? 'student' : 'coach', coach_id },
    });
  beforeAll(async () => {
    await user(sam, 'Sam', null);
    await user(jordan, 'Jordan', sam);
    await user(ana, 'Ana', sam);
    await prisma.coachProfile.create({ data: { user_id: sam, timezone: 'America/New_York', invite_code: sam.slice(0, 8) } });
    await prisma.sessionType.create({ data: { id: strength, coach_id: sam, name: 'Strength', duration_minutes: 60 } });
    server = await openScheduling(prisma, (id) => prisma.user.findUnique({ where: { id } }), audits);
  });
  afterEach(async () => {
    await new Promise((r) => setTimeout(r, 500));
    await prisma.coachingSession.deleteMany({});
    server.inbox.length = 0;
  });
  afterAll(async () => {
    await server?.close();
    await prisma.$disconnect();
  });
  const book = (client_id: string, starts: Date[], id = randomUUID()) =>
    server.book({ id, client_id, session_type_id: strength, starts: starts.map(iso) }, sam);
  /** The weeks of a row at 9 o'clock on the wall of New York, from the server itself. */
  const weeks = async (count: number, minutes = 0) => {
    const { body } = await server.look({ client_id: jordan, session_type_id: strength, start_at: iso(at(0, minutes)), count: String(count) }, sam);
    return body.dates.map((d) => new Date(d.start_at));
  };

  it('two presses for two clients over the same weeks at once: one stands whole, the other not at all', async () => {
    const a = await weeks(12);
    const b = (await weeks(12, 30)).slice(5, 9);
    const seen: unknown[] = [];
    for (let i = 0; i < 12; i++) {
      const [x, y] = await Promise.all(i % 2 ? [book(jordan, a), book(ana, b)] : [book(ana, b), book(jordan, a)].reverse());
      const [won, lost] = x.status === 201 ? [x, y] : [y, x];
      expect([won.status, lost.status, lost.body.code, lost.body.starts?.length]).toEqual([201, 409, 'SLOT_TAKEN', 4]);
      const rows = await prisma.coachingSession.findMany({ where: { coach_id: sam } });
      expect(new Set(rows.map((r) => r.client_id)).size).toBe(1);
      expect(rows).toHaveLength(won.body.count);
      expect(server.inbox).toHaveLength(1);
      seen.push(won.body.count);
      server.inbox.length = 0;
      await new Promise((r) => setTimeout(r, 200));
      await prisma.coachingSession.deleteMany({});
    }
    process.stdout.write(`L-RACE ${JSON.stringify(seen)}\n`);
  });

  it('a year of Mondays: rows, order, and how long the press takes', async () => {
    const list = await weeks(52);
    const t = Date.now();
    const res = await book(jordan, list);
    process.stdout.write(`L-YEAR ${JSON.stringify([res.status, res.body.count, Date.now() - t])}\n`);
    expect([res.status, res.body.count]).toEqual([201, 52]);
  });

  it('forty clients with a year each leave one coach: how many statements and how long', async () => {
    const sub = randomUUID();
    await user(sub, 'Sub', null);
    const ids = Array.from({ length: 40 }, () => randomUUID());
    for (const id of ids) await user(id, 'Client', sub);
    const HOUR = 60;
    const data = ids.flatMap((client_id, c) =>
      Array.from({ length: 52 }, (_, w) => ({
        coach_id: sub, client_id, status: 'scheduled' as const, title: 'Strength', series_id: client_id,
        start_at: at(w, c * HOUR), end_at: at(w, c * HOUR + 45),
      })),
    );
    await prisma.coachingSession.createMany({ data });
    const life = new SchedulingSessionLifecycleService(
      prisma,
      fakeOf<AuditService>({ write: async () => undefined }),
      fakeOf<SchedulingProviderRegistry>({}),
      fakeOf<BookingEmitter>({}),
    );
    const t = Date.now();
    let out: unknown;
    try {
      out = (await prisma.$transaction((tx) => life.cancelLeftByMove(tx, ids, sub))).length;
    } catch (err) {
      out = String((err as Error).message).slice(-300);
    }
    process.stdout.write(`L-MOVE ${JSON.stringify([out, Date.now() - t])}\n`);
  }, 60_000);
});
