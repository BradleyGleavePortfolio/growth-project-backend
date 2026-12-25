jest.mock('../src/workout/planned-day', () => jest.requireActual('../src/workout/planned-day.brkp2'));
import 'reflect-metadata';
import { ExecutionContext, ForbiddenException, NotFoundException } from '@nestjs/common';
import { GUARDS_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { Test } from '@nestjs/testing';
import { clientWeek } from '../src/coach/client-week';
import { CoachController } from '../src/coach/coach.controller';
import { CoachService } from '../src/coach/coach.service';
import { JwtAuthGuard } from '../src/auth/auth.guard';
import { CoachGuard } from '../src/auth/coach.guard';
import { ROLES_KEY } from '../src/common/decorators/roles.decorator';
import { AuditService } from '../src/audit/audit.service';
import { ConsentService } from '../src/consent/consent.service';
import { PrismaService } from '../src/prisma.service';
import { SubCoachScopeService } from '../src/sub-coach/sub-coach-scope.service';

/**
 * K1WEEK: GET /coach/clients/:id/week, the client file's This week ring
 * (planning/MOCKUP3/K1, Style C). The week edges and time zones of the pure
 * helper, the route's gates, and the zone fallbacks. The live suite with real
 * coaches, a sub-coach, a move and the row layer: test/rls/k1-client-week.spec.ts.
 */
describe('K1WEEK clientWeek: Monday to Sunday in the given zone', () => {
  const at = (iso: string) => new Date(iso);
  const iso = (d: Date) => d.toISOString();
  const LA = 'America/Los_Angeles';
  const NY = 'America/New_York';

  it('a Wednesday in Los Angeles: the week from local Monday midnight to the next', () => {
    const w = clientWeek(at('2026-10-14T16:41:00Z'), LA);
    expect([w.start, w.today, iso(w.from), iso(w.to)]).toEqual([
      '2026-10-12',
      '2026-10-14',
      '2026-10-12T07:00:00.000Z',
      '2026-10-19T07:00:00.000Z',
    ]);
  });

  it('Sunday 23:59 is still this week; Monday 00:00 starts the next', () => {
    expect(clientWeek(at('2026-10-19T03:59:00Z'), NY)).toMatchObject({
      start: '2026-10-12',
      today: '2026-10-18',
    });
    expect(clientWeek(at('2026-10-19T04:00:00Z'), NY)).toMatchObject({
      start: '2026-10-19',
      today: '2026-10-19',
    });
  });

  it('one instant is a new week in New York and still last week in Los Angeles', () => {
    const now = at('2026-10-19T05:30:00Z');
    expect(clientWeek(now, NY).start).toBe('2026-10-19');
    expect(clientWeek(now, LA).start).toBe('2026-10-12');
  });

  it('a DST week runs midnight to midnight: 169 hours in the fall, 167 in the spring', () => {
    const fall = clientWeek(at('2026-10-28T19:00:00Z'), LA);
    expect([fall.start, iso(fall.from), iso(fall.to)]).toEqual([
      '2026-10-26',
      '2026-10-26T07:00:00.000Z',
      '2026-11-02T08:00:00.000Z',
    ]);
    expect(fall.to.getTime() - fall.from.getTime()).toBe(169 * 3_600_000);
    const spring = clientWeek(at('2026-03-04T20:00:00Z'), LA);
    expect([spring.start, iso(spring.from), iso(spring.to)]).toEqual([
      '2026-03-02',
      '2026-03-02T08:00:00.000Z',
      '2026-03-09T07:00:00.000Z',
    ]);
  });

  it('dayOf gives the local day: a program day stored at 12:00 UTC keeps its date across US zones', () => {
    const w = clientWeek(at('2026-10-14T13:41:00Z'), NY);
    expect(w.dayOf(at('2026-10-12T04:00:00Z'))).toBe('2026-10-12');
    expect(w.dayOf(at('2026-10-19T03:59:00Z'))).toBe('2026-10-18');
    for (const tz of [LA, NY, 'Pacific/Honolulu']) {
      expect(clientWeek(at('2026-10-14T13:41:00Z'), tz).dayOf(at('2026-10-13T12:00:00Z'))).toBe(
        '2026-10-13',
      );
    }
  });
});

describe('K1WEEK route: coaches only, through the coach guards', () => {
  it('is GET clients/:id/week with @Roles(coach, owner) under JwtAuthGuard and CoachGuard', () => {
    const handler = CoachController.prototype.getClientWeek;
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe('clients/:id/week');
    expect(Reflect.getMetadata(ROLES_KEY, handler)).toEqual(['coach', 'owner']);
    expect(Reflect.getMetadata(GUARDS_METADATA, CoachController)).toEqual(
      expect.arrayContaining([JwtAuthGuard, CoachGuard]),
    );
  });

  it('a client (student) is refused before the service runs', () => {
    const ctx = {
      switchToHttp: () => ({
        getRequest: () => ({ user: { id: 'c1', role: 'student' } }),
        getResponse: () => ({}),
        getNext: () => ({}),
      }),
    } as ExecutionContext;
    expect(() => new CoachGuard().canActivate(ctx)).toThrow(ForbiddenException);
  });
});

describe('K1WEEK service: the zone that defines the week, and the gates', () => {
  const NOW = new Date('2026-10-14T13:41:00Z');
  type Row = {
    id: string;
    scheduled_for: Date;
    completed_at: Date | null;
    skipped_at: Date | null;
  };
  type Bounds = { where: { scheduled_for: { gte: Date; lt: Date } } };
  type Opts = {
    found?: boolean;
    shared?: boolean;
    zones?: Record<string, string>;
    profiles?: Record<string, string>;
  };
  async function build(opts: Opts) {
    // The table: the rows inside the bounds asked for, by moment, then id, as the read orders them.
    const table: Row[] = [];
    const findMany = jest.fn(async ({ where }: Bounds) => {
      const { gte, lt } = where.scheduled_for;
      const rows = table.filter((x) => x.scheduled_for >= gte && x.scheduled_for < lt);
      return rows.sort((x, y) => +x.scheduled_for - +y.scheduled_for || x.id.localeCompare(y.id));
    });
    const prisma = {
      user: {
        findFirst: jest.fn(async () => (opts.found === false ? null : { id: 'client' })),
        findUnique: jest.fn(async ({ where }: { where: { id: string } }) => ({
          coach_id: where.id === 'client' ? 'head' : null,
        })),
      },
      notificationPreferences: {
        findUnique: jest.fn(async ({ where }: { where: { user_id: string } }) => {
          const tz = opts.zones?.[where.user_id];
          return tz ? { timezone: tz, timezone_updated_at: NOW } : null;
        }),
      },
      coachProfile: {
        findUnique: jest.fn(async ({ where }: { where: { user_id: string } }) => {
          const tz = opts.profiles?.[where.user_id];
          return tz ? { timezone: tz } : null;
        }),
      },
      clientWorkoutAssignment: { findMany },
    };
    const audit = { write: jest.fn(async () => undefined) };
    const mod = await Test.createTestingModule({
      providers: [
        CoachService,
        { provide: PrismaService, useValue: prisma },
        { provide: AuditService, useValue: audit },
        {
          provide: ConsentService,
          useValue: { coachCanAccess: jest.fn(async () => opts.shared !== false) },
        },
        { provide: SubCoachScopeService, useValue: { isSubCoach: jest.fn(async () => false) } },
      ],
    }).compile();
    const service = mod.get(CoachService);
    /** The week read for workouts saved as the routes save them, new Date(the text sent): "text day" each. */
    const days = async (planned: string, now = NOW) => {
      table.length = 0;
      for (const id of planned.split(' ')) {
        table.push({ id, scheduled_for: new Date(id), completed_at: null, skipped_at: null });
      }
      const { assignments } = await service.getClientWeek('caller', 'client', 'coach', {}, now);
      return assignments.map((a) => `${a.id} ${a.day}`);
    };
    return { service, table, findMany, audit, days };
  }
  const inZone = (tz: string) => build({ zones: { client: tz } });

  it("the client's own zone wins over their coach's and the caller's", async () => {
    const { service, days } = await build({
      zones: { client: 'America/New_York', caller: 'Asia/Tokyo' },
      profiles: { head: 'America/Los_Angeles' },
    });
    const out = await service.getClientWeek('caller', 'client', 'coach', {}, NOW);
    expect(out).toEqual({
      week_start: '2026-10-12',
      today: '2026-10-14',
      shared: true,
      can_edit_days: true,
      assignments: [],
    });
    expect(
      await days('2026-10-12T03:59Z 2026-10-12T04:00Z 2026-10-19T03:59Z 2026-10-19T04:00Z'),
    ).toEqual(['2026-10-12T04:00Z 2026-10-12', '2026-10-19T03:59Z 2026-10-18']);
  });

  it("C1V2-C1: a shared week reads each day's skipped_at, so a skipped day is not read as missed", async () => {
    const { service, findMany } = await build({});
    await service.getClientWeek('caller', 'client', 'coach', {}, NOW);
    expect(findMany.mock.calls[0][0]).toMatchObject({
      select: { completed_at: true, skipped_at: true },
    });
  });

  it("no zone of their own: the client's coach's profile zone", async () => {
    const { days } = await build({
      zones: { caller: 'Asia/Tokyo' },
      profiles: { head: 'America/Chicago' },
    });
    expect(
      await days('2026-10-12T04:59Z 2026-10-12T05:00Z 2026-10-19T04:59Z 2026-10-19T05:00Z'),
    ).toEqual(['2026-10-12T05:00Z 2026-10-12', '2026-10-19T04:59Z 2026-10-18']);
  });

  it("nothing known for the client: the caller's zone, then Pacific", async () => {
    const tokyo = await build({ zones: { caller: 'Asia/Tokyo' } });
    expect(
      await tokyo.days('2026-10-11T14:59Z 2026-10-11T15:00Z 2026-10-18T14:59Z 2026-10-18T15:00Z'),
    ).toEqual(['2026-10-11T15:00Z 2026-10-12', '2026-10-18T14:59Z 2026-10-18']);
    const none = await build({});
    expect(
      await none.days('2026-10-12T06:59Z 2026-10-12T07:00Z 2026-10-19T06:59Z 2026-10-19T07:00Z'),
    ).toEqual(['2026-10-12T07:00Z 2026-10-12', '2026-10-19T06:59Z 2026-10-18']);
  });

  it('Workouts not shared: shared false, no assignment read', async () => {
    const { service, findMany } = await build({
      shared: false,
      zones: { client: 'America/New_York' },
    });
    const out = await service.getClientWeek('caller', 'client', 'coach', {}, NOW);
    expect(out).toEqual({
      week_start: '2026-10-12',
      today: '2026-10-14',
      shared: false,
      can_edit_days: true,
      assignments: [],
    });
    expect(findMany).not.toHaveBeenCalled();
  });

  it("not the caller's client now: 404, nothing read and no view audited", async () => {
    const { service, findMany, audit } = await build({ found: false });
    await expect(service.getClientWeek('caller', 'client', 'coach', {}, NOW)).rejects.toThrow(
      NotFoundException,
    );
    expect(findMany).not.toHaveBeenCalled();
    expect(audit.write).not.toHaveBeenCalled();
  });

  // COACH-WEEK-DAY-BE: a plain date is saved as that day at 00:00 UTC, the evening before in the US.
  it('New York: a plain Monday and Tuesday stand on their own days, the next plain Monday in its own week', async () => {
    const { days } = await inZone('America/New_York');
    expect(await days('2026-10-12 2026-10-13 2026-10-19')).toEqual([
      '2026-10-12 2026-10-12',
      '2026-10-13 2026-10-13',
    ]);
  });

  // Abidjan is on UTC all year. A phone that sends "UTC" gives no zone (usableTimeZone), so Pacific applies.
  it.each([
    'America/Los_Angeles',
    'Pacific/Honolulu',
    'Asia/Tokyo',
    'Pacific/Auckland',
    'Africa/Abidjan',
    'UTC',
  ])(
    '%s: a plain Monday, Tuesday and Sunday stand on their own days, the days beside the week in theirs',
    async (tz) => {
      const { days } = await inZone(tz);
      expect(await days('2026-10-11 2026-10-12 2026-10-13 2026-10-18 2026-10-19')).toEqual([
        '2026-10-12 2026-10-12',
        '2026-10-13 2026-10-13',
        '2026-10-18 2026-10-18',
      ]);
    },
  );

  it.each([
    ['fall', '2026-10-28T19:00Z', '2026-10-25 2026-10-26 2026-11-01 2026-11-02'],
    ['spring', '2026-03-04T20:00Z', '2026-03-01 2026-03-02 2026-03-08 2026-03-09'],
  ])(
    'the week the clock changes in %s holds its plain Monday and Sunday only',
    async (_, now, planned) => {
      const [, monday, sunday] = planned.split(' ');
      for (const tz of ['America/New_York', 'America/Los_Angeles']) {
        const { days } = await inZone(tz);
        expect(await days(planned, new Date(now))).toEqual([
          `${monday} ${monday}`,
          `${sunday} ${sunday}`,
        ]);
      }
    },
  );

  it('a program day at 12:00 UTC and a real moment near midnight stay on the local day they fall on', async () => {
    const { days } = await inZone('America/New_York');
    const monday = '2026-10-12T00:30-04:00 2026-10-12T12:00Z 2026-10-12T23:30-04:00';
    const sunday = '2026-10-18T00:30-04:00 2026-10-18T12:00Z 2026-10-18T23:30-04:00';
    const beside = '2026-10-11T23:30-04:00 2026-10-19T00:30-04:00';
    expect(await days(`${beside} ${monday} ${sunday}`)).toEqual([
      ...monday.split(' ').map((at) => `${at} 2026-10-12`),
      ...sunday.split(' ').map((at) => `${at} 2026-10-18`),
    ]);
  });

  it('runs by day, then moment, then id: Monday 21:00 before a plain Tuesday, whose moment is an hour earlier', async () => {
    const { days, findMany } = await inZone('America/New_York');
    expect(
      await days('2026-10-13T07:00-04:00 2026-10-13T00:00Z 2026-10-13 2026-10-12T21:00-04:00'),
    ).toEqual([
      '2026-10-12T21:00-04:00 2026-10-12',
      '2026-10-13 2026-10-13',
      '2026-10-13T00:00Z 2026-10-13',
      '2026-10-13T07:00-04:00 2026-10-13',
    ]);
    const orderBy = [{ scheduled_for: 'asc' }, { id: 'asc' }];
    expect(findMany.mock.calls[0][0]).toMatchObject({ orderBy });
  });

  it('a done and a skipped day keep their marks, and a row keeps its five fields', async () => {
    const { service, table } = await inZone('America/New_York');
    const at = new Date('2026-10-12');
    table.push({ id: 'done', scheduled_for: at, completed_at: NOW, skipped_at: null });
    table.push({ id: 'skipped', scheduled_for: at, completed_at: null, skipped_at: NOW });
    const out = await service.getClientWeek('caller', 'client', 'coach', {}, NOW);
    expect(out.assignments).toEqual([
      { id: 'done', scheduled_for: at, completed_at: NOW, skipped_at: null, day: '2026-10-12' },
      { id: 'skipped', scheduled_for: at, completed_at: null, skipped_at: NOW, day: '2026-10-12' },
    ]);
  });

  // The days the phone names (assignmentDay, src/utils/workout/workoutDay.ts at its main 8e1f88ee), run once in New
  // York, Los Angeles, Honolulu, Tokyo and Auckland. The coach reads that day, in its own week and in no other.
  it.each([
    ['2026-10-12', '2026-10-12 2026-10-12 2026-10-12 2026-10-12 2026-10-12'],
    ['2026-10-13', '2026-10-13 2026-10-13 2026-10-13 2026-10-13 2026-10-13'],
    ['2026-10-19', '2026-10-19 2026-10-19 2026-10-19 2026-10-19 2026-10-19'],
    ['2026-10-13T12:00Z', '2026-10-13 2026-10-13 2026-10-13 2026-10-13 2026-10-14'],
    ['2026-10-12T00:00:00.001Z', '2026-10-11 2026-10-11 2026-10-11 2026-10-12 2026-10-12'],
    ['2026-10-12T03:30Z', '2026-10-11 2026-10-11 2026-10-11 2026-10-12 2026-10-12'],
    ['2026-10-12T10:30Z', '2026-10-12 2026-10-12 2026-10-12 2026-10-12 2026-10-12'],
    ['2026-10-18T23:59:59.999Z', '2026-10-18 2026-10-18 2026-10-18 2026-10-19 2026-10-19'],
    ['2026-11-01T09:30Z', '2026-11-01 2026-11-01 2026-10-31 2026-11-01 2026-11-01'],
    ['2027-01-01', '2027-01-01 2027-01-01 2027-01-01 2027-01-01 2027-01-01'],
  ])('%s: the coach reads the day the client reads, in five zones', async (moment, phone) => {
    const read: string[] = [];
    for (const tz of [
      'America/New_York',
      'America/Los_Angeles',
      'Pacific/Honolulu',
      'Asia/Tokyo',
      'Pacific/Auckland',
    ]) {
      const { days } = await inZone(tz);
      for (const week of [-7, 0, 7]) {
        read.push(...(await days(moment, new Date(Date.parse(moment) + week * 86_400_000))));
      }
    }
    expect(read).toEqual(phone.split(' ').map((day) => `${moment} ${day}`));
  });
});
