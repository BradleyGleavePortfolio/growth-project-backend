import { BadRequestException, ForbiddenException } from '@nestjs/common';
import type { Prisma, SessionStatus } from '@prisma/client';
import { isRFC3339 } from 'class-validator';
import { PrismaService } from '../prisma.service';
import { SchedulingAccessService } from './scheduling-access.service';
import { SchedulingOpenSlotsService, notLapsed } from './scheduling-open-slots.service';
import { SESSION_VIEW_INCLUDE, meetingLinkStatus, toSessionView } from './scheduling-session.view';
import type { MeetingLinkStatus, SessionView } from './scheduling-session.view';
import { computeCalendar, localDayKey } from './slot-computer.service';
import type { CalendarDays } from './slot-computer.service';
import {
  OCCUPYING_SESSION_STATUSES,
  SchedulingErrorCode,
  dateOnly,
  schedulingError,
} from './scheduling.types';
import type { ActorContext } from './scheduling.types';

const DAY_MS = 24 * 60 * 60_000;
/** What one answer holds at most. Beyond either it is a 400, never a list that is cut. */
interface Reach {
  ms: number;
  sessions: number;
  tooMuch: string;
}
// A week in which the clocks go back is 169 hours long, so 8 days and not 7.
const WEEK: Reach = {
  ms: 8 * DAY_MS,
  sessions: 1000,
  tooMuch: 'Ask for at most 8 days at a time.',
};
// The grid of a month is up to six weeks, and that hour.
const MONTH: Reach = {
  ms: 42 * DAY_MS + 60 * 60_000,
  sessions: 2000,
  tooMuch: 'Ask for at most six weeks at a time.',
};
// What holds or held the coach's time. Canceled, declined and expired do not.
const CALENDAR_STATUSES = [...OCCUPYING_SESSION_STATUSES, 'completed', 'no_show'] as const;

// GET /scheduling/coach/calendar. Sessions and stretches together cover
// [from, to) without a gap. The coach's notice and booking window are named,
// not worked in: a stretch says what the calendar is, not what a client may
// still book this minute.
export interface CoachCalendarPayload extends CalendarDays {
  from: string;
  to: string;
  timezone: string;
  generated_at: string;
  min_notice_minutes: number;
  booking_window_days: number;
  sessions: SessionView[];
}

/** A session as the month names it: who, when and what. All the rest is in the week. */
export interface MonthSession {
  id: string;
  client_id: string | null;
  client_name: string | null;
  start_at: Date;
  end_at: Date;
  status: SessionStatus;
  /** The name of its kind, else its own title. */
  name: string;
  meeting_link_status: MeetingLinkStatus;
  repeats: boolean;
}

export interface DayOff {
  /** YYYY-MM-DD in the coach's zone. */
  date: string;
  note: string | null;
}

// GET /scheduling/coach/calendar/month.
export interface CoachMonthPayload {
  from: string;
  to: string;
  timezone: string;
  generated_at: string;
  sessions: MonthSession[];
  days_off: DayOff[];
}

const MONTH_SESSION_SELECT = {
  id: true,
  client_id: true,
  start_at: true,
  end_at: true,
  status: true,
  title: true,
  video_url: true,
  series_id: true,
  client: { select: { name: true } },
  session_type: { select: { name: true } },
} satisfies Prisma.CoachingSessionSelect;

const OVERRIDE_SELECT = {
  date: true,
  start_minute: true,
  end_minute: true,
  kind: true,
  note: true,
} satisfies Prisma.CoachAvailabilityOverrideSelect;
type OverrideRow = Prisma.CoachAvailabilityOverrideGetPayload<{ select: typeof OVERRIDE_SELECT }>;

function assertCoach(actor: ActorContext): void {
  if (actor.role === 'coach') return;
  throw new ForbiddenException(
    'Your calendar belongs to a coach account. Sign in as the coach to see it.',
  );
}

function invalid(message: string): BadRequestException {
  return new BadRequestException(schedulingError(SchedulingErrorCode.INVALID_TIME, message));
}

function parseRange(args: { from?: unknown; to?: unknown }, most: Reach): { from: Date; to: Date } {
  // A full time with its offset, as toISOString writes it: Date reads far
  // more ("week 3" is a day in 2001 to it) and guesses a missing zone.
  const read = (v: unknown) => (isRFC3339(v) ? new Date(String(v)) : new Date(NaN));
  const from = read(args.from);
  const to = read(args.to);
  if (!(from.getTime() < to.getTime())) {
    throw invalid('Those days could not be read. Reload Calendar.');
  }
  if (to.getTime() - from.getTime() > most.ms) throw invalid(most.tooMuch);
  return { from, to };
}

const isFromMidnightToMidnight = (o: OverrideRow) =>
  o.start_minute === 0 && o.end_minute === 24 * 60;

/**
 * The whole days off from `first` to `last`, each once and in order, by the
 * rules the week's stretches are drawn by: an EXTRA opens a day off again, and
 * a block from 0:00 to 24:00 is the whole day too. Of two notes the first in
 * the alphabet stands, as it does in the week.
 */
function wholeDaysOff(rows: OverrideRow[], first: string, last: string): DayOff[] {
  const days = new Map<string, OverrideRow[]>();
  for (const row of rows) {
    const date = row.date.toISOString().slice(0, 10);
    if (date >= first && date <= last) days.set(date, [...(days.get(date) ?? []), row]);
  }
  return [...days]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .flatMap(([date, day]) => {
      const off = day.filter((o) => o.kind !== 'extra');
      const unset = off.filter((o) => o.start_minute === null);
      if (unset.length > 0 && off.length < day.length) return [];
      const whole = unset.length > 0 ? unset : off.filter(isFromMidnightToMidnight);
      if (whole.length === 0) return [];
      const [note = null] = whole.flatMap((o) => o.note || []).sort();
      return [{ date, note }];
    });
}

export class SchedulingCoachCalendarService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: SchedulingAccessService,
    private readonly openSlots: SchedulingOpenSlotsService,
  ) {}

  /** The caller's own calendar, coach accounts only. At most eight reads, whatever is in it. */
  async getMyCalendar(
    actor: ActorContext,
    args: { from?: unknown; to?: unknown },
  ): Promise<CoachCalendarPayload> {
    assertCoach(actor);
    const { from, to } = parseRange(args, WEEK);
    const now = new Date();
    const [inputs, kinds, sessions] = await Promise.all([
      this.openSlots.loadCalendarRows(
        this.prisma,
        actor.id,
        new Date(from.getTime() - DAY_MS),
        new Date(to.getTime() + DAY_MS),
      ),
      this.prisma.sessionType.findMany({
        where: { coach_id: actor.id, archived_at: null },
        select: { id: true, duration_minutes: true },
      }),
      this.weekSessions(actor.id, from, to, now),
    ]);
    if (sessions.length > WEEK.sessions) throw invalid(WEEK.tooMuch);
    const days = computeCalendar({
      from,
      to,
      coachTimezone: inputs.timezone,
      windows: inputs.windows,
      overrides: inputs.overrides,
      bookings: inputs.bookings,
      bufferBeforeMinutes: inputs.options.buffer_before_minutes,
      bufferAfterMinutes: inputs.options.buffer_after_minutes,
      dailyMax: inputs.options.daily_max_sessions,
      shown: sessions,
      kinds,
    });
    return {
      from: from.toISOString(),
      to: to.toISOString(),
      timezone: inputs.timezone,
      generated_at: now.toISOString(),
      min_notice_minutes: inputs.options.min_notice_minutes,
      booking_window_days: inputs.options.booking_window_days,
      sessions: sessions.map((s) => toSessionView(s, actor, now)),
      ...days,
    };
  }

  /**
   * The caller's own month, coach accounts only: the sessions its weeks name,
   * in few words each, and the whole days off. At most five reads, whatever is
   * in it.
   */
  async getMyMonth(
    actor: ActorContext,
    args: { from?: unknown; to?: unknown },
  ): Promise<CoachMonthPayload> {
    assertCoach(actor);
    const { from, to } = parseRange(args, MONTH);
    const now = new Date();
    const [timezone, overrides, sessions] = await Promise.all([
      this.openSlots.coachTimezone(this.prisma, actor.id),
      this.prisma.coachAvailabilityOverride.findMany({
        where: { coach_id: actor.id, date: { gte: dateOnly(from, -1), lte: dateOnly(to, 1) } },
        select: OVERRIDE_SELECT,
      }),
      this.monthSessions(actor.id, from, to, now),
    ]);
    if (sessions.length > MONTH.sessions) throw invalid(MONTH.tooMuch);
    return {
      from: from.toISOString(),
      to: to.toISOString(),
      timezone,
      generated_at: now.toISOString(),
      sessions: sessions.map((s) => ({
        id: s.id,
        client_id: s.client_id,
        client_name: s.client?.name ?? null,
        start_at: s.start_at,
        end_at: s.end_at,
        status: s.status,
        name: s.session_type?.name ?? s.title,
        meeting_link_status: meetingLinkStatus({ ...s, video_url: null }),
        repeats: !!s.series_id,
      })),
      days_off: wholeDaysOff(
        overrides,
        localDayKey(from, timezone),
        localDayKey(new Date(to.getTime() - 1), timezone),
      ),
    };
  }

  private async weekSessions(coachId: string, from: Date, to: Date, now: Date) {
    const shown = await this.sessionsShown(coachId, from, to, now);
    return this.prisma.coachingSession.findMany({
      ...shown,
      take: WEEK.sessions + 1,
      include: SESSION_VIEW_INCLUDE,
    });
  }

  private async monthSessions(coachId: string, from: Date, to: Date, now: Date) {
    const shown = await this.sessionsShown(coachId, from, to, now);
    return this.prisma.coachingSession.findMany({
      ...shown,
      take: MONTH.sessions + 1,
      select: MONTH_SESSION_SELECT,
    });
  }

  /** Which sessions stand in a coach's calendar, and in what order: one rule for week and month. */
  private async sessionsShown(coachId: string, from: Date, to: Date, now: Date) {
    const stillTheirs = await this.access.sessionsStillTheirs(coachId);
    return {
      where: {
        coach_id: coachId,
        status: { in: [...CALENDAR_STATUSES] },
        // The lower bound (longer than any session) keeps the read on the index.
        start_at: { gte: new Date(from.getTime() - DAY_MS), lt: to },
        end_at: { gt: from },
        // Two rules that are each an OR: side by side here, never spread into
        // one object, where the second would silently replace the first.
        AND: [stillTheirs, notLapsed(now)],
      },
      orderBy: [{ start_at: 'asc' }, { id: 'asc' }],
    } satisfies Prisma.CoachingSessionFindManyArgs;
  }
}
