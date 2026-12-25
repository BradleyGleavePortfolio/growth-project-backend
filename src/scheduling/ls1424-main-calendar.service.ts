import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { isRFC3339 } from 'class-validator';
import { PrismaService } from '../prisma.service';
import { SchedulingAccessService } from './scheduling-access.service';
import { SchedulingOpenSlotsService, notLapsed } from './scheduling-open-slots.service';
import { SESSION_VIEW_INCLUDE, toSessionView } from './scheduling-session.view';
import type { SessionView } from './scheduling-session.view';
import { computeCalendar } from './slot-computer.service';
import type { CalendarDays } from './slot-computer.service';
import {
  OCCUPYING_SESSION_STATUSES,
  SchedulingErrorCode,
  schedulingError,
} from './scheduling.types';
import type { ActorContext } from './scheduling.types';

const DAY_MS = 24 * 60 * 60_000;
// A week in which the clocks go back is 169 hours long, so 8 days and not 7.
const MAX_DAYS = 8;
const MAX_SESSIONS = 1000;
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

function invalid(message: string): BadRequestException {
  return new BadRequestException(schedulingError(SchedulingErrorCode.INVALID_TIME, message));
}

function parseRange(args: { from?: unknown; to?: unknown }): { from: Date; to: Date } {
  // A full time with its offset, as toISOString writes it: Date reads far
  // more ("week 3" is a day in 2001 to it) and guesses a missing zone.
  const read = (v: unknown) => (isRFC3339(v) ? new Date(String(v)) : new Date(NaN));
  const from = read(args.from);
  const to = read(args.to);
  if (!(from.getTime() < to.getTime())) {
    throw invalid('Those days could not be read. Reload Calendar.');
  }
  if (to.getTime() - from.getTime() > MAX_DAYS * DAY_MS) {
    throw invalid('Ask for at most 8 days at a time.');
  }
  return { from, to };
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
    if (actor.role !== 'coach') {
      throw new ForbiddenException(
        'Your calendar belongs to a coach account. Sign in as the coach to see it.',
      );
    }
    const { from, to } = parseRange(args);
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
      this.loadSessions(actor.id, from, to, now),
    ]);
    if (sessions.length > MAX_SESSIONS) throw invalid('Ask for at most 8 days at a time.');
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

  private async loadSessions(coachId: string, from: Date, to: Date, now: Date) {
    const stillTheirs = await this.access.sessionsStillTheirs(coachId);
    return this.prisma.coachingSession.findMany({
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
      take: MAX_SESSIONS + 1,
      include: SESSION_VIEW_INCLUDE,
    });
  }
}
