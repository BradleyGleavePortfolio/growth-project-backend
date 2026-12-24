/**
 * SESSIONS-REPEAT-BE (#203-E205, #203-E207, d114), live on the replayed
 * migration chain: what a coach reads before booking a client. The number in a
 * name is the point of the order it holds; the rest is in
 * test/coach-booking-dates.spec.ts and test/scheduling-coach-booking.spec.ts.
 *
 * Runs in the rls-live-tests job on a superuser copy of rls_replay.
 * Gate: TEST_DATABASE_URL. No URL -> skip, except under CI=true (hard failure).
 */
import { randomUUID } from 'crypto';
import { PrismaService } from '../../src/prisma.service';
import { iso, openScheduling, plus } from '../utils/coach-booking-world';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('coach-booking-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
const WEEK = 7 * 24 * 60;

(DB_URL ? describe : describe.skip)('a coach looks before booking a client, live', () => {
  const statements: string[] = [];
  const prisma = new PrismaService({
    datasources: { db: { url: DB_URL } },
    log: [{ emit: 'event', level: 'query' }],
  });
  const [sam, lee, jordan, ana] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const [strength, call] = [randomUUID(), randomUUID()];
  // Noon in UTC two days from now: Phoenix has 5:00 AM then, on the same day, the whole year.
  const first = new Date(Math.floor(Date.now() / 86_400_000) * 86_400_000 + 2.5 * 86_400_000);
  const at = (week: number, minutes = 0) => plus(first, week * WEEK + minutes);
  let server: Awaited<ReturnType<typeof openScheduling>>;
  const look = (more: Record<string, string> = {}) =>
    server.look(
      {
        client_id: jordan,
        session_type_id: strength,
        start_at: iso(first),
        count: '1',
        ...more,
      },
      sam,
    );
  const session = (start: Date, more: Record<string, unknown> = {}) =>
    prisma.coachingSession.create({
      data: {
        coach_id: sam,
        client_id: ana,
        session_type_id: strength,
        status: 'scheduled',
        title: 'Strength',
        start_at: start,
        end_at: plus(start, 60),
        ...more,
      },
    });

  beforeAll(async () => {
    Reflect.apply(prisma.$on, prisma, [
      'query',
      (e: { query: string }) => void statements.push(e.query),
    ]);
    const user = (id: string, name: string, coach_id: string | null) =>
      prisma.user.create({
        data: {
          id,
          supabase_id: id,
          email: `${id}@example.test`,
          name,
          role: coach_id ? 'student' : 'coach',
          coach_id,
        },
      });
    await user(sam, 'Sam', null);
    await user(lee, 'Lee', null);
    await user(jordan, 'Jordan', sam);
    await user(ana, 'Ana', sam);
    await prisma.coachProfile.create({
      data: { user_id: sam, timezone: 'America/Phoenix', invite_code: sam.slice(0, 8) },
    });
    await prisma.sessionType.createMany({
      data: [
        { id: strength, coach_id: sam, name: 'Strength', duration_minutes: 60 },
        { id: call, coach_id: sam, name: 'Call', duration_minutes: 60 },
      ],
    });
    await prisma.coachAvailability.createMany({
      data: [0, 1, 2, 3, 4, 5, 6].map((day_of_week) => ({
        coach_id: sam,
        day_of_week,
        start_minute: 4 * 60,
        end_minute: 12 * 60,
        session_type_id: strength,
      })),
    });
    server = await openScheduling(prisma, (id) => prisma.user.findUnique({ where: { id } }), []);
  });
  afterEach(async () => {
    await prisma.coachingSession.deleteMany({ where: { coach_id: sam } });
    await prisma.userBlock.deleteMany({ where: { blocker_id: { in: [sam, jordan] } } });
    await prisma.user.updateMany({ where: { id: { in: [jordan, ana] } }, data: { coach_id: sam } });
  });
  afterAll(async () => {
    await server?.close();
    await prisma.$disconnect();
  });

  it('3. 4. 5. 6. twelve sessions: a day off and what others hold are left out with the reason', async () => {
    await prisma.coachAvailabilityOverride.create({
      data: { coach_id: sam, date: new Date(iso(at(2)).slice(0, 10)), kind: 'holiday' },
    });
    await session(at(4, 30));
    await session(at(6), { status: 'requested', request_expires_at: plus(new Date(), 60) });
    await session(at(7), { status: 'requested', request_expires_at: plus(new Date(), -1) });
    await session(at(8), { status: 'canceled' });
    await prisma.notificationPreferences.create({ data: { user_id: jordan } });
    const { status, body } = await look({ count: '12' });
    expect(status).toBe(200);
    expect([body.timezone, body.client_time_zone]).toEqual(['America/Phoenix', null]);
    expect(body.dates.map((d) => d.start_at)).toEqual(
      Array.from({ length: 15 }, (_, week) => iso(at(week))),
    );
    const left = body.dates.flatMap((d, week) =>
      d.skipped ? [[week, d.state, d.taken_by?.client_name]] : [],
    );
    expect(left).toEqual([
      [2, 'time_off', undefined],
      [4, 'taken', 'Ana'],
      [6, 'taken', 'Ana'],
    ]);
    expect(new Set(body.dates.filter((d) => !d.skipped).map((d) => d.state))).toEqual(
      new Set(['open']),
    );
    expect((await look({ session_type_id: call })).body.dates[0].state).toBe('outside_hours');
    await prisma.notificationPreferences.update({
      where: { user_id: jordan },
      data: { timezone: 'Asia/Tokyo', timezone_updated_at: new Date() },
    });
    expect((await look()).body.client_time_zone).toBe('Asia/Tokyo');
  });

  it('4. no name of a client who went to another coach', async () => {
    await session(first);
    await prisma.user.update({ where: { id: ana }, data: { coach_id: lee } });
    expect((await look()).body.dates[0]).toMatchObject({
      state: 'taken',
      taken_by: { client_name: null, start_at: iso(first), end_at: iso(plus(first, 60)) },
    });
  });

  it('10. a client who went to another coach and a block on either side: one answer', async () => {
    const refused = async () => {
      const { status, body } = await look();
      return [status, body.code, body.message];
    };
    const words = [403, 'COACH_NOT_BOOKABLE', 'This client cannot book sessions with you.'];
    for (const [blocker_id, blocked_id] of [
      [sam, jordan],
      [jordan, sam],
    ]) {
      const block = await prisma.userBlock.create({ data: { blocker_id, blocked_id } });
      expect(await refused()).toEqual(words);
      await prisma.userBlock.delete({ where: { id: block.id } });
    }
    expect((await look()).status).toBe(200);
    await prisma.user.update({ where: { id: jordan }, data: { coach_id: lee } });
    expect(await refused()).toEqual(words);
  });

  it('5. 52 dates cost as many statements as one', async () => {
    await session(first);
    const cost = async (count: string) => {
      statements.length = 0;
      const { body } = await look({ count });
      return { dates: body.dates.length, statements: statements.length };
    };
    const one = await cost('1');
    const year = await cost('52');
    expect(one.dates).toBe(2);
    expect(year.dates).toBeGreaterThan(50);
    expect(year.statements).toBe(one.statements);
    expect(one.statements).toBeLessThan(16);
  });
});
