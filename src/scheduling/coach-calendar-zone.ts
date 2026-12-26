import type { Prisma } from '@prisma/client';
import { isValidTimezone } from '../common/validators/is-valid-timezone.validator';
import { usableTimeZone } from '../notifications/local-time';

// COACH-ZONE-BE: which clock a coach's calendar runs on. Every reader asks here.

/** The calendar's clock of a coach who has none and whose phone never gave one. */
export const DEFAULT_COACH_TIMEZONE = 'America/Los_Angeles';

/** What the answer is read from: the select of a coach's User row. */
export const COACH_ZONE_SELECT = {
  coach_profile: { select: { timezone: true } },
  notification_prefs: { select: { timezone: true, timezone_updated_at: true } },
} as const;

type CoachZones = {
  coach_profile?: { timezone: string | null } | null;
  notification_prefs?: { timezone: string; timezone_updated_at: Date | null } | null;
};

/**
 * The coach's own zone: the one in the profile, else the one the coach's phone
 * gave. A preferences row without timezone_updated_at only holds the column's
 * default (see notifications/recipient-timezone.ts). Null: nobody gave one.
 */
export function knownCoachZone(coach: CoachZones | null | undefined): string | null {
  const profile = coach?.coach_profile?.timezone;
  if (profile && isValidTimezone(profile)) return profile;
  const phone = coach?.notification_prefs;
  return phone?.timezone_updated_at ? usableTimeZone(phone.timezone) : null;
}

/** The zone the calendar runs on: the coach's own, else Los Angeles. */
export function coachCalendarZone(coach: CoachZones | null | undefined): string {
  return knownCoachZone(coach) ?? DEFAULT_COACH_TIMEZONE;
}

/**
 * Keep the first zone a coach's phone or settings give as the calendar's: a
 * wall clock that stays, so a later one never moves it. Runs in the save of
 * `given` and BEFORE it, because a zone the person gave earlier is home, not
 * the new one. Never over a zone that stands there, also one that is written
 * meanwhile (the where). A client account: nothing.
 */
export async function keepCalendarZone(
  tx: Prisma.TransactionClient,
  userId: string,
  given: string,
): Promise<void> {
  const person = await tx.user.findUnique({
    where: { id: userId },
    select: { role: true, ...COACH_ZONE_SELECT },
  });
  const profile = person?.coach_profile;
  if (!profile || person.role === 'student' || isValidTimezone(profile.timezone)) return;
  await tx.coachProfile.updateMany({
    where: { user_id: userId, timezone: profile.timezone },
    data: { timezone: knownCoachZone(person) ?? given },
  });
}
