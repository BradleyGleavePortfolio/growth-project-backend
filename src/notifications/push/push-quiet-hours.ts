import { NotificationKind } from '../notification-kind';
import { QuietHoursPolicy } from '../nudges/quiet-hours.policy';
import { clockWindowEnd, usableTimeZone } from '../local-time';
import type { PushContext } from './lock-screen-copy';

// QUIET-ZERO (owner #DYN-E121, January 2): nobody has quiet hours unless they picked them. A push goes at once, at any
// hour. This file decides when a push may go; the worker asks it again at the moment of sending.
//
// Picked quiet hours (NotificationPreferences.quiet_hours_enabled with both times): the push waits until their own end,
// in the person's own zone. Only the sound waits: the message and the inbox row are written at once by the sender.
// Urgent, goes all the same:
//   - an explicitly urgent push (a critical safety alert);
//   - the 1 h session reminder, always;
//   - any booking event whose session (or, for a move, the old or the new time) starts before the end + URGENT_LEAD_MS:
//     waiting would deliver it too late to act on (a 07:30 session cancelled at 23:00).
//
// Own reminders of TGP (OWN_REMINDERS, or `context.daytime`): nobody acted just now, TGP's own clock picked the moment,
// so they keep a decent time of the day, 08:00 to 21:00 of the person (QuietHoursPolicy, the nudges' schedule). That is
// their own schedule and has nothing to do with quiet hours.
//
// No usable zone for the recipient (none supplied and no coach zone): neither window can be placed, so the push is sent
// now rather than guessed in a zone that may be wrong. recipient-timezone.ts falls back to the coach's zone first.

export const URGENT_LEAD_MS = 2 * 60 * 60_000;

const BOOKING_KINDS: ReadonlySet<string> = new Set([
  NotificationKind.BOOKING_REQUESTED,
  NotificationKind.BOOKING_CONFIRMED,
  NotificationKind.BOOKING_DECLINED,
  NotificationKind.BOOKING_CANCELLED,
  NotificationKind.BOOKING_RESCHEDULED,
  NotificationKind.BOOKING_REMINDER_24H,
  NotificationKind.BOOKING_REMINDER_1H,
]);

/** Reminders TGP itself makes up. A kind that a person's act can also cause is marked by its sender: `context.daytime`. */
const OWN_REMINDERS: ReadonlySet<string> = new Set([
  NotificationKind.NUDGE_MISSED_CHECKIN,
  NotificationKind.NUDGE_STREAK_BROKEN,
  NotificationKind.NUDGE_ONBOARDING_ABANDONED,
  NotificationKind.NUDGE_INACTIVE,
  NotificationKind.MISSED_CHECKIN,
  NotificationKind.WEIGHT_TREND_ALERT,
  NotificationKind.PLAN_RENEWAL,
  NotificationKind.TRIAL_ENDING,
  NotificationKind.DUNNING_BLOCKER,
]);

/** What a sender stores with a push that TGP's own clock sends. */
export interface DaytimeContext {
  daytime?: true;
}

/** Quiet hours a person picked, "HH:MM" on their own clock; over midnight when `start` is the later one. */
export interface QuietHours {
  start: string;
  end: string;
}

/** The columns pickedQuietHours reads. */
export const QUIET_HOURS_SELECT = {
  quiet_hours_enabled: true,
  quiet_hours_start: true,
  quiet_hours_end: true,
} as const;

/** The quiet hours the person picked, or null. The two times alone are schema defaults nobody chose: they never count. */
export function pickedQuietHours(
  prefs: Record<string, unknown> | null | undefined,
): QuietHours | null {
  const { quiet_hours_enabled: on, quiet_hours_start: start, quiet_hours_end: end } = prefs ?? {};
  return on === true && typeof start === 'string' && typeof end === 'string'
    ? { start, end }
    : null;
}

export type QuietHoursOutcome =
  | { deliverAt: Date; deferred: false; reason: 'open' | 'urgent' | 'no-zone' }
  | { deliverAt: Date; deferred: true; reason: 'quiet_hours' | 'daytime' };

function sessionTimes(context: PushContext | null | undefined): number[] {
  if (!context) return [];
  return [context.scheduledAt, context.newScheduledAt, context.oldScheduledAt]
    .filter((v): v is string => typeof v === 'string')
    .map((v) => new Date(v).getTime())
    .filter((t) => Number.isFinite(t));
}

export function quietHoursFor(args: {
  kind: string;
  timeZone: string | null | undefined;
  context?: (PushContext & DaytimeContext) | null;
  urgent?: boolean;
  /** The quiet hours the recipient picked (pickedQuietHours), null for nobody's. */
  picked: QuietHours | null;
  now: Date;
}): QuietHoursOutcome {
  const { now, picked } = args;
  const tz = usableTimeZone(args.timeZone);
  if (!tz) return { deliverAt: now, deferred: false, reason: 'no-zone' };
  const quietEnd = (at: Date) => picked && clockWindowEnd(at, tz, picked.start, picked.end);
  const end = quietEnd(now);

  if (end) {
    if (args.urgent || args.kind === NotificationKind.BOOKING_REMINDER_1H) {
      return { deliverAt: now, deferred: false, reason: 'urgent' };
    }
    if (BOOKING_KINDS.has(args.kind)) {
      const tooLate = sessionTimes(args.context).some((t) => t < end.getTime() + URGENT_LEAD_MS);
      if (tooLate) return { deliverAt: now, deferred: false, reason: 'urgent' };
    }
  }
  const held: QuietHoursOutcome = end
    ? { deliverAt: end, deferred: true, reason: 'quiet_hours' }
    : { deliverAt: now, deferred: false, reason: 'open' };
  if (!OWN_REMINDERS.has(args.kind) && args.context?.daytime !== true) return held;

  // The first moment that is in the day and outside of the picked hours. Hours that cover the whole day leave none:
  // then the person's own end decides alone.
  const day = QuietHoursPolicy.evaluate(held.deliverAt, tz).deferred_until;
  if (!day) return held;
  const clash = quietEnd(day);
  if (!clash) return { deliverAt: day, deferred: true, reason: end ? 'quiet_hours' : 'daytime' };
  return QuietHoursPolicy.evaluate(clash, tz).allowed
    ? { deliverAt: clash, deferred: true, reason: 'quiet_hours' }
    : held;
}
