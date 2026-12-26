import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { usableTimeZone } from '../notifications/local-time';
import { PrismaService } from '../prisma.service';
import { COACH_ZONE_SELECT, coachCalendarZone } from './coach-calendar-zone';
import type { UpdateBookingOptionsDto } from './dto/scheduling.dto';
import { toBookingOptions } from './scheduling-open-slots.service';
import {
  BOOKING_OPTION_LIMITS,
  DEFAULT_BOOKING_OPTIONS,
  SchedulingErrorCode,
  formatNoticeMinutes,
  schedulingError,
} from './scheduling.types';
import type { ActorContext, BookingOptions } from './scheduling.types';

// S-AVAIL-122: a coach's own booking options (minimum notice, booking window,
// buffers, optional daily maximum). Coach-only, own data. Stored as additive
// CoachProfile columns whose defaults are today's fixed rules; open slots and
// the locked booking validation read them (SchedulingOpenSlotsService).

export interface BookingOptionsView extends BookingOptions {
  coach_id: string;
  /** COACH-ZONE-BE: the clock the calendar runs on. Not in `defaults` or `limits`: it has none. */
  time_zone: string;
  defaults: BookingOptions;
  limits: typeof BOOKING_OPTION_LIMITS;
  /** OFFER-TIMES-BE: this server takes POST /coach/clients/:id/time-offers. */
  can_offer_times: true;
}

const SELECT = {
  timezone: true,
  booking_min_notice_minutes: true,
  booking_window_days: true,
  booking_buffer_before_min: true,
  booking_buffer_after_min: true,
  booking_daily_max: true,
  booking_cancel_notice_hours: true,
} as const;

const LABELS: Record<keyof BookingOptions, string> = {
  min_notice_minutes: 'Minimum notice (minutes)',
  booking_window_days: 'How far ahead clients may book (days)',
  buffer_before_minutes: 'Buffer before each session (minutes)',
  buffer_after_minutes: 'Buffer after each session (minutes)',
  daily_max_sessions: 'Daily maximum (sessions)',
  cancel_notice_hours: 'Notice to move or cancel (hours)',
};

function assertCoach(actor: ActorContext): void {
  if (actor.role !== 'coach') {
    throw new ForbiddenException(
      'Booking options belong to a coach account. Sign in as the coach to change them.',
    );
  }
}

function invalid(message: string): BadRequestException {
  return new BadRequestException(
    schedulingError(SchedulingErrorCode.INVALID_BOOKING_OPTIONS, message),
  );
}

function view(coachId: string, options: BookingOptions, time_zone: string): BookingOptionsView {
  return {
    coach_id: coachId,
    ...options,
    time_zone,
    defaults: { ...DEFAULT_BOOKING_OPTIONS },
    limits: BOOKING_OPTION_LIMITS,
    can_offer_times: true,
  };
}

/**
 * Validate a partial edit against the merged result. Returns the full options
 * that would be saved. Every refusal names the field and its allowed range.
 */
export function mergeBookingOptions(
  current: BookingOptions,
  patch: UpdateBookingOptionsDto,
): BookingOptions {
  const next: BookingOptions = { ...current };
  const intKeys = [
    'min_notice_minutes',
    'booking_window_days',
    'buffer_before_minutes',
    'buffer_after_minutes',
    'cancel_notice_hours',
  ] as const;
  for (const key of intKeys) {
    const value: unknown = patch[key];
    if (value === undefined) continue;
    const { min, max } = BOOKING_OPTION_LIMITS[key];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
      throw invalid(`${LABELS[key]} must be a whole number from ${min} to ${max}.`);
    }
    next[key] = value;
  }
  const cap: unknown = patch.daily_max_sessions;
  if (cap !== undefined) {
    const { min, max } = BOOKING_OPTION_LIMITS.daily_max_sessions;
    if (cap === null) {
      next.daily_max_sessions = null;
    } else if (typeof cap !== 'number' || !Number.isInteger(cap) || cap < min || cap > max) {
      throw invalid(
        `${LABELS.daily_max_sessions} must be a whole number from ${min} to ${max}, or empty for no limit.`,
      );
    } else {
      next.daily_max_sessions = cap;
    }
  }
  if (next.min_notice_minutes >= next.booking_window_days * 1440) {
    throw invalid(
      `Minimum notice (${formatNoticeMinutes(next.min_notice_minutes)}) must be shorter than how far ahead clients may book (${next.booking_window_days} day${next.booking_window_days === 1 ? '' : 's'}).`,
    );
  }
  return next;
}

export class SchedulingBookingOptionsService {
  constructor(private readonly prisma: PrismaService) {}

  async getMyBookingOptions(actor: ActorContext): Promise<BookingOptionsView> {
    assertCoach(actor);
    const coach = await this.coachRow(actor.id);
    return view(actor.id, toBookingOptions(coach?.coach_profile), coachCalendarZone(coach));
  }

  private coachRow(id: string) {
    const select = { ...COACH_ZONE_SELECT, coach_profile: { select: SELECT } };
    return this.prisma.user.findUnique({ where: { id }, select });
  }

  async updateMyBookingOptions(
    actor: ActorContext,
    patch: UpdateBookingOptionsDto,
  ): Promise<BookingOptionsView> {
    assertCoach(actor);
    const coach = await this.coachRow(actor.id);
    if (!coach?.coach_profile) {
      throw new NotFoundException(
        schedulingError(
          SchedulingErrorCode.COACH_NOT_FOUND,
          'Finish coach setup before changing booking options.',
        ),
      );
    }
    const next = mergeBookingOptions(toBookingOptions(coach.coach_profile), patch);
    // Checked as the notices check a zone (NotificationsService.validateTimeZone); left out: as it is.
    const timezone = patch.time_zone === undefined ? undefined : usableTimeZone(patch.time_zone);
    if (timezone === null) {
      throw invalid('Time zone must be a city the calendar knows, such as America/New_York.');
    }
    const data: Prisma.CoachProfileUpdateInput = {
      booking_min_notice_minutes: next.min_notice_minutes,
      booking_window_days: next.booking_window_days,
      booking_buffer_before_min: next.buffer_before_minutes,
      booking_buffer_after_min: next.buffer_after_minutes,
      booking_daily_max: next.daily_max_sessions,
      booking_cancel_notice_hours: next.cancel_notice_hours,
      ...(timezone ? { timezone } : {}),
    };
    const saved = await this.prisma.coachProfile.update({
      where: { user_id: actor.id },
      data,
      select: SELECT,
    });
    const zone = coachCalendarZone({ ...coach, coach_profile: saved });
    return view(actor.id, toBookingOptions(saved), zone);
  }
}
