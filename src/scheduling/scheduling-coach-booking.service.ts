import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, Logger } from '@nestjs/common';
import type { Prisma, SessionType } from '@prisma/client';
import { isRFC3339 } from 'class-validator';
import { AuditAction, type AuditService } from '../audit/audit.service';
import type { BookingEmitter } from '../notifications/emitters/booking.emitter';
import { usableTimeZone } from '../notifications/local-time';
import { safeLogDiagnostic } from '../observability/orm-diagnostics';
import { PrismaService } from '../prisma.service';
import type { BookClientDto } from './dto/scheduling.dto';
import { auditExpired, expireLapsedForCoach } from './request-expiry';
import { SchedulingAccessService } from './scheduling-access.service';
import { SchedulingOpenSlotsService } from './scheduling-open-slots.service';
import type { CoachCalendarInputs } from './scheduling-open-slots.service';
import {
  OUTER_BOOKING_BOUNDS,
  assertWithinBookingWindow,
} from './scheduling-session-lifecycle.service';
import type { SchedulingSessionLifecycleService } from './scheduling-session-lifecycle.service';
import { SESSION_VIEW_INCLUDE, toSessionView } from './scheduling-session.view';
import type { SessionView } from './scheduling-session.view';
import {
  OCCUPYING_SESSION_STATUSES,
  SchedulingErrorCode,
  hasUsableLink,
  schedulingError,
} from './scheduling.types';
import type { ActorContext } from './scheduling.types';
import { areWeeksApart, seriesDates } from './session-series';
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

/** What a press answers, and each one after it with the same id. */
export interface BookedPayload {
  count: number;
  last_start_at: string;
  /** The first session. */
  session: SessionView;
}

const unreadDates = () =>
  new BadRequestException(
    schedulingError(
      SchedulingErrorCode.INVALID_TIME,
      'Those dates could not be read. Pick the first time again.',
    ),
  );

const slotsTaken = (starts: Date[]) =>
  new ConflictException({
    ...schedulingError(
      SchedulingErrorCode.SLOT_TAKEN,
      starts.length > 1
        ? `${starts.length} of these times were just taken. Look at the dates again.`
        : 'One of these times was just taken. Look at the dates again.',
    ),
    starts: starts.map((start) => start.toISOString()),
  });

/** The overlap that only the database's floor saw: runBookingTx answers it without the starts. */
function isUnnamedOverlap(err: unknown): boolean {
  const body = err instanceof ConflictException ? err.getResponse() : null;
  return (
    typeof body === 'object' &&
    body !== null &&
    'code' in body &&
    body.code === SchedulingErrorCode.SLOT_TAKEN &&
    !('starts' in body)
  );
}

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
  private readonly logger = new Logger(SchedulingCoachBookingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: SchedulingAccessService,
    private readonly openSlots: SchedulingOpenSlotsService,
    private readonly lifecycle: SchedulingSessionLifecycleService,
    private readonly audit: AuditService,
    private readonly bookingEmitter: BookingEmitter,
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
   * Books exactly these starts, all or none. The id of the press is the id of
   * the first session and the mark of the row, so the same press sent again
   * finds it under the lock: the first answer again, nothing written, nobody
   * told twice. Weekly hours and days off do not bind a coach.
   */
  async book(actor: ActorContext, dto: BookClientDto): Promise<BookedPayload> {
    assertCoachAccount(actor);
    const count = readCount(dto.starts.length);
    const starts = dto.starts.map(readStart);
    const [first, last] = [starts[0], starts[count - 1]];
    // One clock for the whole press, read once the calendar is ours.
    let now: Date;
    let minutes = 0;
    const calendarOf = (db: Db) =>
      this.openSlots.loadCalendarInputs(db, actor.id, first, last, {
        sessionTypeId: null,
        excludeSessionId: null,
        now,
      });
    const takenOf = ({ bookings }: Pick<CoachCalendarInputs, 'bookings'>) =>
      starts.filter((start) => {
        const end = new Date(start.getTime() + minutes * MINUTE_MS);
        return bookings.some((s) => s.start_at < end && s.end_at > start);
      });
    const booked = await this.lifecycle
      .runBookingTx(actor.id, actor.role, async (tx) => {
        now = new Date();
        const there = await tx.coachingSession.findUnique({ where: { id: dto.id } });
        if (there) {
          if (there.coach_id !== actor.id || there.client_id !== dto.client_id) throw unreadDates();
          await this.access.assertSessionStillTheirs(actor, there, tx);
          return null;
        }
        const lapsed = await expireLapsedForCoach(tx, actor.id, now);
        const type = await this.bookableType(
          tx,
          actor.id,
          { clientId: dto.client_id, sessionTypeId: dto.session_type_id, count },
          now,
        );
        minutes = type.duration_minutes;
        const calendar = await calendarOf(tx);
        if (!areWeeksApart(starts, calendar.timezone)) throw unreadDates();
        assertWithinBookingWindow(first, now, OUTER_BOOKING_BOUNDS);
        assertWithinBookingWindow(last, now, OUTER_BOOKING_BOUNDS);
        const taken = takenOf(calendar);
        if (taken.length > 0) throw slotsTaken(taken);
        const link = hasUsableLink(type.default_meeting_url) ? type.default_meeting_url : null;
        const rows = starts.map((start_at, i) => ({
          id: i === 0 ? dto.id : randomUUID(),
          coach_id: actor.id,
          client_id: dto.client_id,
          session_type_id: type.id,
          series_id: count > 1 ? dto.id : null,
          status: 'scheduled' as const,
          start_at,
          end_at: new Date(start_at.getTime() + minutes * MINUTE_MS),
          title: type.name,
          video_provider: link ? ('manual' as const) : type.default_video_provider,
          video_url: link,
          approved_at: now,
        }));
        await tx.coachingSession.createMany({ data: rows });
        const coach = await tx.user.findUnique({
          where: { id: actor.id },
          select: { name: true },
        });
        return { ids: rows.map((row) => row.id), type, lapsed, coachName: coach?.name };
      })
      .catch(async (err: unknown) => {
        // Two coaches hold two locks: the same id in the same second.
        if ((err as { code?: unknown } | null)?.code === 'P2002') throw unreadDates();
        if (isUnnamedOverlap(err)) throw slotsTaken(takenOf(await calendarOf(this.prisma)));
        throw err;
      });
    if (!booked) return this.answer(actor, dto.id);

    this.openSlots.invalidateCoach(actor.id);
    await auditExpired(this.audit, booked.lapsed, 'booking');
    await this.audit.write({
      action: AuditAction.SESSION_BOOKED_BY_COACH,
      actorId: actor.id,
      actorRole: actor.role,
      actorEmail: actor.email,
      tenantCoachId: actor.id,
      targetUserId: dto.client_id,
      targetType: 'coaching_session',
      targetId: dto.id,
      ip: actor.ip,
      userAgent: actor.userAgent,
      metadata: {
        count,
        first_start_at: first.toISOString(),
        last_start_at: last.toISOString(),
      },
    });
    await this.bookingEmitter.emitBookedByCoach({
      clientUserId: dto.client_id,
      coachDisplayName: booked.coachName?.slice(0, 32) || 'Your coach',
      otherUserId: actor.id,
      sessionId: dto.id,
      sessionTypeName: booked.type.name,
      scheduledAt: first,
      count,
    });
    try {
      return await this.answer(actor, dto.id);
    } finally {
      void this.provision(booked.ids, actor);
    }
  }

  /** Read from what stands or took place, for the first press and for each one after it. */
  private async answer(actor: ActorContext, id: string): Promise<BookedPayload> {
    const [session, row] = await Promise.all([
      this.prisma.coachingSession.findUniqueOrThrow({
        where: { id },
        include: SESSION_VIEW_INCLUDE,
      }),
      this.prisma.coachingSession.findMany({
        where: {
          coach_id: actor.id,
          OR: [{ id }, { series_id: id }],
          status: { in: [...OCCUPYING_SESSION_STATUSES, 'completed', 'no_show'] },
        },
        select: { start_at: true },
        orderBy: { start_at: 'asc' },
      }),
    ]);
    return {
      count: row.length,
      last_start_at: (row[row.length - 1] ?? session).start_at.toISOString(),
      session: toSessionView(session, actor),
    };
  }

  /** The calendar entry and the link of each session, one after the other. Nobody waits for it. */
  private async provision(ids: string[], actor: ActorContext): Promise<void> {
    for (const id of ids) {
      try {
        await this.lifecycle.provisionSafely(id, actor);
      } catch (err) {
        this.logger.error(`provisioning failed for session=${id}: ${safeLogDiagnostic(err)}`);
      }
    }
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
    const client: ActorContext | null =
      row?.role === 'student' ? { ...row, role: 'student', email: null } : null;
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
