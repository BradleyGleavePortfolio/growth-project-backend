// @ts-nocheck
/** Throwaway live attack of seat LS on two servers. Never merge. */
import { randomUUID } from 'crypto';
import { ERASURE_MANIFEST } from '../../src/account-deletion/account-deletion.manifest';
import { PrismaService } from '../../src/prisma.service';
import { iso, openScheduling, plus } from '../utils/coach-booking-world';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
const WEEK = 7 * 24 * 60;
jest.setTimeout(240_000);
const say = (line: string) => process.stdout.write(`\n● LS ${line}\n`);

(DB_URL ? describe : describe.skip)('LS live', () => {
  const url = { datasources: { db: { url: DB_URL } } };
  const prisma = new PrismaService(url);
  const prisma2 = new PrismaService(url);
  const [sam, lee, jordan, ana, strength] = Array.from({ length: 5 }, () => randomUUID());
  const audits: any[] = [];
  const first = new Date(Math.floor(Date.now() / 86_400_000) * 86_400_000 + 3.7 * 86_400_000);
  const at = (week: number, minutes = 0) => plus(first, week * WEEK + minutes);
  let one: any;
  let two: any;
  const weeks = (from: number, n: number) => Array.from({ length: n }, (_, w) => iso(at(from + w)));
  const press = (server: any, id: string, starts: string[], more: any = {}) =>
    server.book({ id, client_id: jordan, session_type_id: strength, starts, ...more }, sam);
  const rows = () => prisma.coachingSession.findMany({ where: { coach_id: sam }, orderBy: { start_at: 'asc' } });
  const settled = async () => {
    for (let i = 0; i < 400; i++) {
      if ((await prisma.coachingSession.count({ where: { status: 'scheduled', calendar_event_id: null } })) === 0) return;
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  const told = () => [...one.inbox, ...two.inbox];
  beforeAll(async () => {
    const user = (id: string, name: string, coach_id: string | null) =>
      prisma.user.create({ data: { id, supabase_id: id, email: `${id}@example.test`, name, role: coach_id ? 'student' : 'coach', coach_id } });
    await user(sam, 'Sam', null);
    await user(lee, 'Lee', null);
    await user(jordan, 'Jordan', sam);
    await user(ana, 'Ana', sam);
    await prisma.coachProfile.create({ data: { user_id: sam, timezone: 'America/Phoenix', invite_code: sam.slice(0, 8), booking_window_days: 365 } });
    await prisma.sessionType.create({ data: { id: strength, coach_id: sam, name: 'Strength', duration_minutes: 60, auto_approve: true } });
    await prisma.coachAvailability.createMany({
      data: [0, 1, 2, 3, 4, 5, 6].map((day_of_week) => ({ coach_id: sam, day_of_week, start_minute: 0, end_minute: 1440 })),
    });
    const userOf = (id: string) => prisma.user.findUnique({ where: { id } });
    one = await openScheduling(prisma, userOf, audits);
    two = await openScheduling(prisma2, userOf, audits);
  });
  afterEach(async () => {
    await settled();
    await prisma.coachingSession.deleteMany({ where: { coach_id: sam } });
    await prisma.user.updateMany({ where: { id: { in: [jordan, ana] } }, data: { coach_id: sam } });
    for (const list of [audits, one.inbox, two.inbox, one.pushes, two.pushes]) list.length = 0;
  });
  afterAll(async () => {
    await one?.close();
    await two?.close();
    await prisma.$disconnect();
    await prisma2.$disconnect();
  });

  it('the same press from two phones in the second in which a client books the seventh week', async () => {
    const seen: Record<string, number> = {};
    for (let round = 0; round < 25; round++) {
      const id = randomUUID();
      const start = at(6);
      const booking = { coach_id: sam, session_type_id: strength, title: 'x', start_at: iso(start), end_at: iso(plus(start, 60)) };
      const jobs = [
        () => press(one, id, weeks(0, 12)),
        () => press(two, id, weeks(0, 12)),
        () => two.post('sessions', booking, ana),
      ];
      const order = [[0, 1, 2], [2, 0, 1], [0, 2, 1]][round % 3];
      const out: any[] = [];
      await Promise.all(order.map(async (j) => (out[j] = await jobs[j]())));
      await settled();
      const all = await rows();
      const mine = all.filter((r) => r.client_id === jordan).length;
      const hers = all.filter((r) => r.client_id === ana).length;
      const notices = told().filter((n: any) => n.user_id === jordan).length;
      const key = `${out.map((o) => o.status)} jordan=${mine} ana=${hers} notices=${notices} starts=${out.filter((o) => o.status === 409 && o.body.starts).map((o) => o.body.starts.length)}`;
      seen[key] = (seen[key] ?? 0) + 1;
      expect([[12, 0, 1], [0, 1, 0]]).toContainEqual([mine, hers, notices]);
      await prisma.coachingSession.deleteMany({ where: { coach_id: sam } });
      for (const list of [audits, one.inbox, two.inbox, one.pushes, two.pushes]) list.length = 0;
    }
    say(`three at once: ${JSON.stringify(seen)}`);
  });

  it('two presses that share three dates, two ids, two servers', async () => {
    const seen: Record<string, number> = {};
    for (let round = 0; round < 15; round++) {
      const both = await Promise.all([press(one, randomUUID(), weeks(0, 6)), press(two, randomUUID(), weeks(3, 6))]);
      expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
      const lost = both.find((r) => r.status === 409);
      expect(lost.body.starts).toEqual(weeks(3, 3));
      expect(await rows()).toHaveLength(6);
      seen[`${both.map((r) => r.status)}`] = (seen[`${both.map((r) => r.status)}`] ?? 0) + 1;
      await settled();
      await prisma.coachingSession.deleteMany({ where: { coach_id: sam } });
    }
    say(`two rows that share dates: ${JSON.stringify(seen)}`);
  });

  it('a client cancels the session in the way in the same second', async () => {
    const seen: Record<string, number> = {};
    for (let round = 0; round < 25; round++) {
      const held = await prisma.coachingSession.create({
        data: { coach_id: sam, client_id: ana, session_type_id: strength, status: 'scheduled', title: 'x', start_at: at(3), end_at: at(3, 60), calendar_event_id: 'x' },
      });
      const [p, c] = await Promise.all([press(one, randomUUID(), weeks(0, 6)), two.post(`sessions/${held.id}/cancel`, {}, ana)]);
      const mine = (await rows()).filter((r) => r.client_id === jordan).length;
      expect(c.status).toBe(200);
      expect([p.status, mine]).toEqual(p.status === 201 ? [201, 6] : [409, 0]);
      const key = `${p.status} ${p.body.starts ? `starts=${p.body.starts.length}` : ''}`;
      seen[key] = (seen[key] ?? 0) + 1;
      await settled();
      await prisma.coachingSession.deleteMany({ where: { coach_id: sam } });
    }
    say(`a cancel at the same second: ${JSON.stringify(seen)}`);
  });

  it('a press of 52 beside ten bookings of clients: nobody waits into a refusal', async () => {
    const t0 = Date.now();
    const jobs = [press(one, randomUUID(), weeks(0, 52))];
    for (let i = 0; i < 10; i++) {
      const start = at(i, 120 + i);
      jobs.push(two.post('sessions', { coach_id: sam, session_type_id: strength, title: 'x', start_at: iso(start), end_at: iso(plus(start, 60)) }, ana));
    }
    const out = await Promise.all(jobs);
    say(`52 beside ten: ${out.map((o) => o.status)} in ${Date.now() - t0} ms`);
    expect(out.map((o) => o.status)).toEqual(Array(11).fill(201));
  });

  it('a client who deletes the account after a row was booked: what stands in the calendar', async () => {
    const id = randomUUID();
    expect((await press(one, id, weeks(0, 12))).status).toBe(201);
    await settled();
    const step: any = ERASURE_MANIFEST.find((e) => e.model === 'CoachingSession' && e.field === 'client_id');
    await prisma.coachingSession.updateMany({ where: { client_id: jordan }, data: step.action.data });
    const after = await rows();
    const look = await one.look({ client_id: ana, session_type_id: strength, start_at: iso(at(0)), count: '3' }, sam);
    say(`after the deletion: ${after.length} rows ${[...new Set(after.map((r) => `${r.status} ${r.title} client=${r.client_id}`))]}; the look: ${look.body.dates.slice(0, 2).map((d: any) => `${d.state} ${JSON.stringify(d.taken_by?.client_name)}`)}`);
    const cut = await one.post(`sessions/${id}/cancel`, { following: true }, sam);
    say(`one cancel of all that follow: ${cut.status} ${[...new Set((await rows()).map((r) => r.status))]}`);
    const again = await press(one, id, weeks(0, 12));
    say(`the same press after the deletion: ${again.status} ${again.body.code}`);
  });

  it('a NUL in a text: what comes back, and nothing is written', async () => {
    const a = await press(one, randomUUID(), weeks(0, 2), { client_id: `${jordan}\u0000` });
    const b = await press(one, randomUUID(), weeks(0, 2), { session_type_id: `${strength}\u0000` });
    const c = await one.look({ client_id: `${jordan}\u0000`, session_type_id: strength, start_at: iso(at(0)), count: '1' }, sam);
    say(`NUL: ${a.status} ${b.status} ${c.status} ${JSON.stringify(a.body).slice(0, 200)}`);
    expect(await rows()).toEqual([]);
  });
});
