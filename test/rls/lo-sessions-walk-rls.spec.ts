/** LO seat: the whole walk, by the real routes: a year booked, 14 days to think, the nightly run, the times booked again. */
import { randomUUID } from 'crypto';
import { AccountDeletionService } from '../../src/account-deletion/account-deletion.service';
import { AuditAction, AuditService } from '../../src/audit/audit.service';
import type { BookingEmitter } from '../../src/notifications/emitters/booking.emitter';
import { PrismaService } from '../../src/prisma.service';
import type { SchedulingProviderRegistry } from '../../src/scheduling/providers/scheduling-provider.registry';
import { SessionReminderJob } from '../../src/scheduling/jobs/reminder.job';
import { SchedulingSessionLifecycleService } from '../../src/scheduling/scheduling-session-lifecycle.service';
import { iso, openScheduling, plus } from '../utils/coach-booking-world';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') throw new Error('lo-sessions-walk: no TEST_DATABASE_URL');
type Deps = ConstructorParameters<typeof AccountDeletionService>;
const DAY = 86_400_000;

(DB_URL ? describe : describe.skip)('LO walk', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const [sam, lee, jordan, ana, strength] = Array.from({ length: 5 }, () => randomUUID());
  const audit = new AuditService(prisma);
  let asked = 0;
  const down = async () => { asked += 1; throw new Error('the calendar is down'); };
  const lifecycle = new SchedulingSessionLifecycleService(
    prisma,
    audit,
    stub<SchedulingProviderRegistry>({ resolveCalendar: () => ({ cancelEvent: down }), resolveVideo: () => ({ cancelMeeting: down }) }),
    stub<BookingEmitter>(new Proxy({}, { get: () => async () => { throw new Error('somebody was told'); } })),
  );
  const deletion = new AccountDeletionService(
    prisma, audit,
    stub<Deps[2]>({ get: () => undefined }),
    stub<Deps[3]>({ getClient: () => ({ auth: { admin: { deleteUser: async () => ({ error: null }) } } }) }),
    stub<Deps[4]>({}),
    stub<Deps[5]>({ collect: async () => [], withoutRetainedMedia: async () => [], purge: async () => ({ removed: 0, byKind: {} }) }),
    stub<Deps[6]>({ collectSubscriptionIds: async () => [], collectUnboundAttemptSubscriptionIds: async () => [], cancelAll: async () => ({ canceled: 0, alreadyInactive: 0 }) }),
    stub<Deps[7]>({ collect: async () => ({}), erase: async () => ({ outcomes: {}, left: null }) }),
    lifecycle,
  );
  const first = new Date(Math.floor(Date.now() / DAY) * DAY + 2.5 * DAY);
  const starts = Array.from({ length: 52 }, (_, w) => iso(plus(first, w * 7 * 24 * 60)));
  const press = (client_id: string) => ({ id: randomUUID(), client_id, session_type_id: strength, starts });
  let server: Awaited<ReturnType<typeof openScheduling>>;

  beforeAll(async () => {
    const user = (id: string, name: string, coach_id: string | null) => prisma.user.create({
      data: { id, supabase_id: id, email: `${id}@example.test`, name, role: coach_id ? 'student' : 'coach', coach_id } });
    await user(sam, 'Sam', null);
    await user(lee, 'Lee', null);
    await user(jordan, 'Jordan', sam);
    await user(ana, 'Ana', sam);
    await prisma.coachProfile.create({ data: { user_id: sam, timezone: 'America/Phoenix', invite_code: sam.slice(0, 8) } });
    await prisma.sessionType.create({ data: { id: strength, coach_id: sam, name: 'Strength', duration_minutes: 60 } });
    server = await openScheduling(prisma, (id) => prisma.user.findUnique({ where: { id } }), []);
  });
  afterAll(async () => { await server?.close(); await prisma.$disconnect(); });

  it('a year of weeks goes at the nightly run and not before; the coach books the same times again', async () => {
    expect((await server.book(press(jordan), sam)).status).toBe(201);
    for (let i = 0; i < 200 && (await prisma.coachingSession.count({ where: { coach_id: sam, calendar_event_id: null } })); i++) await new Promise((r) => setTimeout(r, 25));
    const now = new Date();
    const other = await prisma.coachingSession.create({ data: { coach_id: lee, client_id: jordan, status: 'scheduled', title: 'Lee', start_at: plus(now, 600), end_at: plus(now, 660) } });
    const begun = await prisma.coachingSession.create({ data: { coach_id: sam, client_id: jordan, status: 'scheduled', title: 'Now', start_at: plus(now, -10), end_at: plus(now, 50) } });
    const ahead = () => prisma.coachingSession.groupBy({ by: ['status', 'end_reason'], where: { coach_id: sam, start_at: { gt: now } }, _count: true });

    // 13 days after the yes: nothing has gone, and Ana cannot have a time.
    await prisma.user.update({ where: { id: jordan }, data: { deletion_requested_at: new Date(+now - 13 * DAY), deletion_confirmed_at: new Date(+now - 13 * DAY) } });
    await deletion.runFinalizeCron();
    expect(await ahead()).toEqual([{ status: 'scheduled', end_reason: null, _count: 52 }]);
    expect((await server.book(press(ana), sam)).status).toBe(409);

    // 15 days after: the nightly run, while the calendar's provider is down.
    await prisma.user.update({ where: { id: jordan }, data: { deletion_confirmed_at: new Date(+now - 15 * DAY) } });
    const t0 = Date.now();
    expect(await deletion.runFinalizeCron()).toMatchObject({ finalized: 1, errors: 0 });
    console.log(`LO nightly run with 52 sessions: ${Date.now() - t0} ms; provider asked ${asked}`);
    expect(await ahead()).toEqual([{ status: 'canceled', end_reason: 'account_deleted', _count: 52 }]);
    expect(await prisma.coachingSession.findUnique({ where: { id: other.id } })).toMatchObject({ status: 'canceled', client_id: null });
    expect(await prisma.coachingSession.findUnique({ where: { id: begun.id } })).toMatchObject({ status: 'scheduled', ended_at: null });
    expect(await prisma.user.findUnique({ where: { id: jordan } })).toMatchObject({ deleted_at: expect.any(Date), name: 'Deleted user' });

    // Nobody is reminded, week and month are empty ahead, by the phone's own routes.
    const due = await new SessionReminderJob(prisma, stub<BookingEmitter>({})).findDueReminders(60 * 24 * 365);
    expect(due.filter((s) => s.coach_id === sam || s.coach_id === lee)).toEqual([]);
    const range = (days: number) => `?${new URLSearchParams({ from: iso(new Date(+now + DAY)), to: iso(new Date(+now + days * DAY)) })}`;
    for (const path of [`coach/calendar${range(8)}`, `coach/calendar/month${range(40)}`]) {
      const { status, body } = await server.call('GET', path, sam);
      expect([path.split('?')[0], status, body.sessions]).toEqual([path.split('?')[0], 200, []]);
    }

    // The same 52 times for Ana, by the press that was refused above.
    const look = await server.look({ client_id: ana, session_type_id: strength, start_at: starts[0], count: '52' }, sam);
    expect(look.body.dates.filter((d) => d.state === 'taken')).toEqual([]);
    expect(await server.book(press(ana), sam)).toMatchObject({ status: 201, body: { count: 52 } });

    // A second night changes nothing and writes no second audit row.
    const rows = () => prisma.auditLog.count({ where: { tenant_coach_id: sam, action: AuditAction.SESSION_CANCELED } });
    expect(await rows()).toBe(52);
    await deletion.runFinalizeCron();
    expect(await rows()).toBe(52);
  }, 120_000);

  it('a deletion taken back leaves every session where it was', async () => {
    const mine = { coach_id: sam, client_id: ana, status: 'scheduled' as const };
    const before = await prisma.coachingSession.count({ where: mine });
    await prisma.user.update({ where: { id: ana }, data: { deletion_requested_at: new Date(), deletion_confirmed_at: new Date() } });
    await deletion.cancelDeletion(ana, {});
    await deletion.runFinalizeCron();
    expect(await prisma.coachingSession.count({ where: mine })).toBe(before);
  });
});
