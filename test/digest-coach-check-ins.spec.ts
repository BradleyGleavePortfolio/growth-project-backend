// The coach digest's check-in numbers follow the client's current coach and
// the client's "Check-ins and habits" switch. Fails on main: the numbers were
// keyed on the coach stamped on each check-in, so a moved client's check-ins
// kept counting for the former coach. The unread-messages count likewise
// leaves out the moved client's old thread (owner 4, GAPS1).
import { ConfigService } from '@nestjs/config';
import { ConsentService } from '../src/consent/consent.service';
import { DigestService } from '../src/notifications/digest.service';
import { NotificationsService } from '../src/notifications/notifications.service';
import { PrismaService } from '../src/prisma.service';
import { whereMatches } from './utils/notification-where';
import { stub } from './utils/trial-fakes';

type Where = { coach_id?: string; user_id?: { in: string[] } };

it("coach digest: a moved client's check-ins and unread messages leave the former coach's numbers; unshared ones are left out", async () => {
  // client-1 moved from coach-A to coach-B; client-2 turned check-in sharing off.
  const coachOf: Record<string, string> = { 'client-1': 'coach-B', 'client-2': 'coach-B' };
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const rows = [
    { user_id: 'client-1', coach_id: 'coach-A', date: today }, // logged before the move
    { user_id: 'client-2', coach_id: 'coach-B', date: today },
  ];
  const match = (w: Where) =>
    rows.filter(
      (r) =>
        (w.coach_id === undefined || w.coach_id === r.coach_id) &&
        (!w.user_id || w.user_id.in.includes(r.user_id)),
    );

  const prisma = Object.create(PrismaService.prototype);
  Object.defineProperty(prisma, 'user', {
    value: {
      findMany: async ({ where }: { where: { coach_id: string } }) =>
        Object.keys(coachOf)
          .filter((id) => coachOf[id] === where.coach_id)
          .map((id) => ({ id, name: `Client ${id}` })),
      findUnique: async () => ({ role: 'coach' }),
    },
  });
  Object.defineProperty(prisma, 'checkIn', {
    value: {
      count: async ({ where }: { where: Where }) => match(where).length,
      findMany: async ({ where }: { where: Where }) =>
        match(where).map((r) => ({ user_id: r.user_id })),
    },
  });
  // client-1 wrote to coach-A before the move and to coach-B after it; both unread.
  const messages = [
    { coach_id: 'coach-A', client_id: 'client-1', sender_id: 'client-1', read_at: null },
    { coach_id: 'coach-B', client_id: 'client-1', sender_id: 'client-1', read_at: null },
  ];
  type MessageWhere = {
    coach_id: string;
    client?: { coach_id: string };
    sender_id: { not: string };
  };
  Object.defineProperty(prisma, 'coachMessage', {
    value: {
      count: async ({ where }: { where: MessageWhere }) =>
        messages.filter(
          (m) =>
            m.coach_id === where.coach_id &&
            (!where.client || coachOf[m.client_id] === where.client.coach_id) &&
            m.sender_id !== where.sender_id.not,
        ).length,
    },
  });
  const consent = Object.create(ConsentService.prototype);
  Object.defineProperty(consent, 'grantedScopesByClient', {
    value: async (_coach: string, ids: string[], scopes: string[]) =>
      new Map(ids.filter((id) => id !== 'client-2').map((id) => [id, new Set(scopes)])),
  });
  const svc = new DigestService(
    prisma,
    Object.create(NotificationsService.prototype),
    new ConfigService({}),
    consent,
  );

  const former = await svc['_buildCoachDigestData']('coach-A', 'weekly');
  expect(former.rosterStats).toMatchObject({
    activeCount: 0,
    checkinsToday: 0,
    weeklyCheckinsCount: 0,
    unreadMessages: 0,
  });

  const current = await svc['_buildCoachDigestData']('coach-B', 'weekly');
  expect(current.rosterStats).toMatchObject({
    activeCount: 2,
    checkinsToday: 1,
    weeklyCheckinsCount: 1,
    needingReview: 0,
    unreadMessages: 1, // only the thread with coach-B; the old thread never reaches the new coach
    avgConsistencyPct: 14, // 1 check-in / (1 sharing client x 7 days)
  });
  expect(current.alertClients).toEqual([]);
});

// NUDGE-ROLE: the weekly mail goes out on Sunday at 08:00 UTC, when it is still Saturday in Hawaii and in Alaska in
// winter. There the coach's own day was counted beside the seven before it: 8 of 7, 114 percent.
describe('the weekly summary of a coach counts seven days wherever the coach is', () => {
  afterEach(() => jest.useRealTimers());

  it.each([
    ['2027-01-17', 'Pacific/Honolulu'],
    ['2027-01-17', 'America/Anchorage'],
    ['2027-07-18', 'America/Anchorage'],
    ['2027-01-17', 'America/Los_Angeles'],
    ['2027-03-14', 'America/New_York'],
    ['2027-01-17', 'Europe/Berlin'],
    ['2027-01-17', 'Pacific/Kiritimati'],
  ])('Sunday %s, a coach in %s', async (sunday, timezone) => {
    const now = new Date(`${sunday}T08:00:00Z`);
    jest.useFakeTimers({ now, doNotFake: ['nextTick', 'setImmediate'] });
    // A client who checks in every day, the send day too: where the client is, it may be a day later than at the coach's.
    const rows = Array.from({ length: 15 }, (_, back) => ({
      user_id: 'jordan',
      date: new Date(Date.parse(sunday) - back * 86_400_000),
    }));
    const hits = (args: { where: unknown }) => rows.filter((r) => whereMatches(r, args.where));
    const prisma = {
      user: { findMany: async () => [{ id: 'jordan', name: 'Jordan Reed' }] },
      checkIn: {
        count: async (args: { where: unknown }) => hits(args).length,
        findMany: async (args: { where: unknown }) => hits(args),
      },
      coachMessage: { count: async () => 0 },
      notificationPreferences: {
        findUnique: async () => ({ timezone, timezone_updated_at: new Date(0) }),
      },
    };
    const svc = new DigestService(
      stub<PrismaService>(prisma),
      Object.create(NotificationsService.prototype),
      new ConfigService({}),
    );
    const { rosterStats } = await svc['_buildCoachDigestData']('sam', 'weekly');
    expect(rosterStats).toMatchObject({ weeklyCheckinsCount: 7, avgConsistencyPct: 100 });
  });
});
