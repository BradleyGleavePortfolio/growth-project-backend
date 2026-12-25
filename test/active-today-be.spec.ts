// ACTIVE-TODAY (DECISION on growth-project-mobile#1221): the tile and the big
// line on the coach's Home count the clients who checked in since the coach's
// own midnight: the same day as the ring "Check-ins", on the same rows.
import type { PrismaService } from '../src/prisma.service';
import type { AdminPtmService } from '../src/admin/ptm/admin-ptm.service';
import type { CoachAlertsService } from '../src/coach/coach-alerts.service';
import { CommandCenterService } from '../src/coach/command-center/command-center.service';
import { stub } from './utils/trial-fakes';

interface CheckIn {
  user_id: string;
  date: Date;
  logged_at: Date;
  reviewed_by_coach: boolean;
}
type Bounds = { gte?: Date; lte?: Date };
interface GroupArgs {
  by: ['user_id' | 'reviewed_by_coach'];
  where: { user_id: { in: string[] }; date?: Bounds; logged_at?: Bounds };
}

const within = (value: Date, { gte, lte }: Bounds = {}) =>
  (!gte || value >= gte) && (!lte || value <= lte);

/** One check-in: whose, on which date of the client, saved when. */
const checkIn = (user_id: string, date: string, at: string): CheckIn => ({
  user_id,
  date: new Date(`${date}T00:00:00Z`),
  logged_at: new Date(at),
  reviewed_by_coach: false,
});

/** The Home of a coach in `timezone` at `now`, over these check-ins of the clients a, b and c. */
async function homeOf(timezone: string | null, now: string, rows: CheckIn[], home = true) {
  const groupBy = async ({ by: [key], where }: GroupArgs) => {
    const found = rows.filter(
      (r) =>
        where.user_id.in.includes(r.user_id) &&
        within(r.date, where.date) &&
        within(r.logged_at, where.logged_at),
    );
    return [...new Set(found.map((r) => r[key]))].map((value) => ({
      [key]: value,
      _count: { _all: found.filter((r) => r[key] === value).length },
    }));
  };
  const none = { findMany: async () => [], groupBy: async () => [], count: async () => 0 };
  const prisma = stub<PrismaService>({
    user: { findMany: async () => ['a', 'b', 'c'].map((id) => ({ id, name: id })) },
    notificationPreferences: { findUnique: async () => null },
    coachProfile: { findUnique: async () => (timezone ? { timezone } : null) },
    checkIn: { groupBy, count: async () => rows.length },
    coachMessage: none,
    coachNudge: none,
    coachAlert: none,
    clientSignal: none,
    ptmPrediction: none,
    userBlock: none,
    communityCohort: none,
    $queryRaw: async () => [],
  });
  const service = new CommandCenterService(
    prisma,
    stub<AdminPtmService>({}),
    stub<CoachAlertsService>({}),
  );
  jest.spyOn(Date, 'now').mockReturnValue(Date.parse(now));
  const out = await service.getOverview('coach', { home, now: new Date(now) });
  return { active: out.active_today, ring: out.home?.rings.check_ins.submitted };
}

afterEach(() => jest.restoreAllMocks());

const LA = 'America/Los_Angeles'; // midnight is 07:00Z in October, 08:00Z in December
const YESTERDAY_EVENING = checkIn('a', '2026-10-13', '2026-10-14T03:00:00Z'); // 20:00 in Los Angeles
const THIS_MORNING = checkIn('b', '2026-10-14', '2026-10-14T07:01:00Z'); // 00:01 in Los Angeles

describe("active today starts at the coach's own midnight, as the ring does", () => {
  it.each<[string, string | null, string, CheckIn[], number]>([
    [
      'a check-in of last evening does not count this morning',
      LA,
      '2026-10-14T15:00:00Z',
      [YESTERDAY_EVENING],
      0,
    ],
    ['one just after midnight does', LA, '2026-10-14T15:00:00Z', [THIS_MORNING], 1],
    [
      'both together: only the one of today',
      LA,
      '2026-10-14T15:00:00Z',
      [YESTERDAY_EVENING, THIS_MORNING],
      1,
    ],
    [
      'before midnight it is still the evening before',
      LA,
      '2026-10-14T06:59:00Z',
      [YESTERDAY_EVENING],
      1,
    ],
    [
      'at midnight exactly the count starts again',
      LA,
      '2026-10-14T07:00:00Z',
      [YESTERDAY_EVENING],
      0,
    ],
    [
      'a coach in Auckland: 01:00 there counts, though the server still has the day before',
      'Pacific/Auckland',
      '2026-10-13T20:00:00Z', // 09:00 on the 14th
      [
        checkIn('a', '2026-10-14', '2026-10-13T12:00:00Z'),
        checkIn('b', '2026-10-13', '2026-10-13T10:59:00Z'),
      ],
      1,
    ],
    [
      'a coach in Honolulu: the server is at the next day, the coach is not',
      'Pacific/Honolulu',
      '2026-10-15T05:00:00Z', // 19:00 on the 14th
      [
        checkIn('a', '2026-10-14', '2026-10-14T10:00:00Z'),
        checkIn('b', '2026-10-14', '2026-10-14T09:59:00Z'),
      ],
      1,
    ],
    [
      'the day the clocks go back is 25 hours long: 00:30 still counts at 23:45',
      LA,
      '2026-11-02T07:45:00Z',
      [
        checkIn('a', '2026-11-01', '2026-11-01T07:30:00Z'),
        checkIn('b', '2026-10-31', '2026-11-01T06:59:00Z'),
      ],
      1,
    ],
    [
      'the day the clocks go forward is 23 hours long: the last evening is out at 23:30',
      LA,
      '2027-03-15T06:30:00Z',
      [
        checkIn('a', '2027-03-14', '2027-03-14T08:00:00Z'),
        checkIn('b', '2027-03-13', '2027-03-14T07:45:00Z'),
      ],
      1,
    ],
    [
      'a coach with no zone on file is on Los Angeles',
      null,
      '2026-10-14T15:00:00Z',
      [YESTERDAY_EVENING, THIS_MORNING],
      1,
    ],
    [
      'a check-in saved today for a day of last week is not one of today',
      LA,
      '2026-10-14T15:00:00Z',
      [checkIn('a', '2026-10-07', '2026-10-14T14:00:00Z'), THIS_MORNING],
      1,
    ],
    ['nobody checked in', LA, '2026-10-14T15:00:00Z', [], 0],
  ])('%s', async (_case, timezone, now, rows, active) => {
    expect(await homeOf(timezone, now, rows)).toEqual({ active, ring: active });
  });

  it('a client who saved two check-ins today (today and the day before) counts once', async () => {
    const both = [
      checkIn('a', '2026-10-13', '2026-10-14T14:00:00Z'),
      checkIn('a', '2026-10-14', '2026-10-14T14:05:00Z'),
    ];
    expect(await homeOf(LA, '2026-10-14T15:00:00Z', both)).toEqual({ active: 1, ring: 2 });
  });

  it('is the same number for an app that does not ask for the Home day', async () => {
    const rows = [YESTERDAY_EVENING, THIS_MORNING];
    expect(await homeOf(LA, '2026-10-14T15:00:00Z', rows, false)).toEqual({ active: 1 });
  });
});
