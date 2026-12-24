import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import type { Prisma, SessionType } from '@prisma/client';
import { isRFC3339 } from 'class-validator';
import { usableTimeZone } from '../notifications/local-time';
import { PrismaService } from '../prisma.service';
import { SchedulingAccessService } from './scheduling-access.service';
import { SchedulingOpenSlotsService } from './scheduling-open-slots.service';
import {
  OUTER_BOOKING_BOUNDS,
  assertWithinBookingWindow,
} from './scheduling-session-lifecycle.service';
import {
  OCCUPYING_SESSION_STATUSES,
  SchedulingErrorCode,
  schedulingError,
} from './scheduling.types';
import type { ActorContext } from './scheduling.types';
import { seriesDates } from './session-series';
import type { DateState } from './session-series';
import { hasWelcomeCallAhead } from './time-offer';

type Db = PrismaService | Prisma.TransactionClient;

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const MAX_SESSIONS = 52;

/** The query of GET /scheduling/coach/bookings/dates, as it came. */
export interface BookingDatesQuery {
  client_id?: unknown;
  session_type_id?: unknown;
  start_at?: unknown;
  count?: unknown;
}

export interface BookingDatesPayload {
  /** The coach's zone: a row keeps its time on this wall clock. */
  timezone: string;
  /** The zone the client supplied, or null. Never a stand-in. */
  client_time_zone: string | null;
  dates: {
    start_at: string;
    end_at: string;
    state: DateState;
    skipped: boolean;
    /** `client_name` is null when the coach may no longer see that client. */
    taken_by: { client_name: string | null; start_at: string; end_at: string } | null;
  }[];
}

const unreadDates = () =>
  new BadRequestException(
    schedulingError(
      SchedulingErrorCode.INVALID_TIME,
      'Those dates could not be read. Pick the first time again.',
    ),
  );

/** A full time with its offset (Date alone reads far more, and guesses a missing zone), on the minute. */
function readStart(value: unknown): Date {
  const start = new Date(isRFC3339(value) ? String(value) : NaN);
  if (start.getTime() % MINUTE_MS !== 0) throw unreadDates();
  return start;
}

function readCount(value: unknown): number {
  const count = /^\d{1,2}$/.test(String(value)) ? Number(value) : 0;
  if (count < 1 || count > MAX_SESSIONS) throw unreadDates();
  return count;
}

/**
 * A coach books a client, once or every week (#203-E205, d114). A coach is
 * bound by no weekly hours, breaks or daily maximum, as in a move: the look
 * says what stands on each date, and the coach decides.
 */
export class SchedulingCoachBookingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: SchedulingAccessService,
    private readonly openSlots: SchedulingOpenSlotsService,
  ) {}

  /** The dates of a booking before it is made. Reads the calendar once for the whole range. */
  async getDates(actor: ActorContext, query: BookingDatesQuery): Promise<BookingDatesPayload> {
    assertCoachAccount(actor);
    const first = readStart(query.start_at);
    const count = readCount(query.count);
    const now = new Date();
    const clientId = String(query.client_id);
    const type = await this.bookableType(
      this.prisma,
      actor.id,
      { clientId, sessionTypeId: String(query.session_type_id), count },
      now,
    );
    assertWithinBookingWindow(first, now, OUTER_BOOKING_BOUNDS);
    const until = new Date(now.getTime() + OUTER_BOOKING_BOUNDS.booking_window_days * DAY_MS);
    const [calendar, prefs] = await Promise.all([
      // The rows reach a day further on both sides, so the last session is inside.
      this.openSlots.loadCalendarInputs(this.prisma, actor.id, first, until, {
        sessionTypeId: type.id,
        excludeSessionId: null,
      }),
      this.prisma.notificationPreferences.findUnique({
        where: { user_id: clientId },
        select: { timezone: true, timezone_updated_at: true },
      }),
    ]);
    const dates = seriesDates(
      { first, count, durationMinutes: type.duration_minutes, until },
      calendar,
    );
    const names = await this.namesOf(
      actor.id,
      dates.flatMap((d) => (d.taken_by ? [d.taken_by.start_at] : [])),
    );
    return {
      timezone: calendar.timezone,
      // The column has a default, so only a stamped zone is the client's own.
      client_time_zone: prefs?.timezone_updated_at ? usableTimeZone(prefs.timezone) : null,
      dates: dates.map(({ taken_by, start_at, end_at, ...rest }) => ({
        start_at: start_at.toISOString(),
        end_at: end_at.toISOString(),
        ...rest,
        taken_by: taken_by && {
          client_name: names.get(taken_by.start_at.getTime()) ?? null,
          start_at: taken_by.start_at.toISOString(),
          end_at: taken_by.end_at.toISOString(),
        },
      })),
    };
  }

  /**
   * Who and what: a client who may book with this coach and is in no block, by
   * the rule of a client's own booking, one sentence for every reason; then a
   * kind this coach offers, and one welcome call at a time.
   */
  private async bookableType(
    db: Db,
    coachId: string,
    ask: { clientId: string; sessionTypeId: string; count: number },
    now: Date,
  ): Promise<SessionType> {
    const row = await db.user.findUnique({
      where: { id: ask.clientId },
      select: { id: true, role: true, coach_id: true },
    });
    const client: ActorContext | null = row && { ...row, email: null };
    // bookableCoachIds and inBlockWithCoach answer for a client account only.
    const bookable =
      client !== null &&
      (await this.access.bookableCoachIds(client, db)).includes(coachId) &&
      !(await this.access.inBlockWithCoach(client, coachId, db));
    if (!bookable) {
      throw new ForbiddenException(
        schedulingError(
          SchedulingErrorCode.COACH_NOT_BOOKABLE,
          'This client cannot book sessions with you.',
        ),
      );
    }
    const type = await this.openSlots.resolveBookableType(coachId, ask.sessionTypeId, db);
    if (type.is_welcome && ask.count > 1) {
      throw new BadRequestException('A welcome call cannot repeat.');
    }
    if (type.is_welcome && (await hasWelcomeCallAhead(db, coachId, ask.clientId, now))) {
      throw new ConflictException(
        schedulingError(
          SchedulingErrorCode.WELCOME_ALREADY_BOOKED,
          'This client already has a welcome call booked. Pick another appointment type.',
        ),
      );
    }
    return type;
  }

  /** The client's name by the start of the session, for those the coach may still see. */
  private async namesOf(coachId: string, starts: Date[]): Promise<Map<number, string | undefined>> {
    if (starts.length === 0) return new Map();
    const sessions = await this.prisma.coachingSession.findMany({
      where: {
        coach_id: coachId,
        status: { in: [...OCCUPYING_SESSION_STATUSES] },
        start_at: { in: starts },
        AND: [await this.access.sessionsStillTheirs(coachId)],
      },
      select: { start_at: true, client: { select: { name: true } } },
    });
    return new Map(sessions.map((s) => [s.start_at.getTime(), s.client?.name]));
  }
}

function assertCoachAccount(actor: ActorContext): void {
  if (actor.role === 'coach') return;
  throw new ForbiddenException(
    'Your calendar belongs to a coach account. Sign in as the coach to see it.',
  );
}
