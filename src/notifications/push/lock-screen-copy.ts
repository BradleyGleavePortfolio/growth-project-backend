import { NotificationKind } from '../notification-kind';
import { dayLabel, formatClock, usableTimeZone } from '../local-time';
import { spacePushCopy, type SpacePushContext } from '../../community/space-push/space-push-policy';

// What a push shows on the lock screen (C-643-2 / push delivery).
//
// A lock screen is readable by anyone holding the phone, so push copy comes
// ONLY from the fixed templates below, one per notification kind (Sol
// B-692-1). No caller-supplied text reaches it: not the inbox body, not a
// display name (a profile name is free-form and can hold an email address or
// a health detail), not message text, not coach-written text, not a health
// value. The only variable part is a session time, rendered here from the
// stored instant and a validated zone. Unknown kinds get the generic line.
// The full detail stays in the inbox row the push opens, inside the app.
// Copy rules: no emojis, no exclamation marks, no first person.

export interface LockScreenCopy {
  title: string;
  body: string;
}

const OPEN = 'Open the app to see it.';
const DETAILS = 'Open the app to see the details.';

// Fixed copy per kind. Every kind a push can carry has a template here.
const TEMPLATES: Record<string, LockScreenCopy> = {
  [NotificationKind.MESSAGE_RECEIVED]: {
    title: 'New message',
    body: 'You have a new message. Open the app to read it.',
  },
  [NotificationKind.BOOKING_REQUESTED]: {
    title: 'Session request',
    body: `There is a new session request. ${OPEN}`,
  },
  [NotificationKind.BOOKING_CONFIRMED]: {
    title: 'Session confirmed',
    body: `Your session is confirmed. ${DETAILS}`,
  },
  [NotificationKind.BOOKING_DECLINED]: {
    title: 'Session request',
    body: `Your session request was declined. ${DETAILS}`,
  },
  [NotificationKind.BOOKING_CANCELLED]: {
    title: 'Session cancelled',
    body: `A session was cancelled. ${DETAILS}`,
  },
  [NotificationKind.BOOKING_RESCHEDULED]: {
    title: 'Session moved',
    body: `A session has a new time. ${OPEN}`,
  },
  [NotificationKind.BOOKING_REMINDER_24H]: {
    title: 'Session reminder',
    body: `You have a session in about 24 hours. ${DETAILS}`,
  },
  [NotificationKind.BOOKING_REMINDER_1H]: {
    title: 'Session starting soon',
    body: `Your session starts in about an hour. ${DETAILS}`,
  },
  // B-714-1 / B-653-1 (B-SCHED2-121): the scheduling train's booking kinds.
  [NotificationKind.BOOKING_LINK_NEEDED]: {
    title: 'Add a call link',
    body: 'A session has no call link yet. Open the app to add one.',
  },
  [NotificationKind.BOOKING_LINK_READY]: {
    title: 'Call link ready',
    body: `The call link for your session is ready. ${OPEN}`,
  },
  [NotificationKind.BOOKING_REQUEST_EXPIRED]: {
    title: 'Session request closed',
    body: `A session request has closed. ${DETAILS}`,
  },
  [NotificationKind.MILESTONE_REACHED]: {
    title: 'New milestone',
    body: `You reached a milestone. ${OPEN}`,
  },
  [NotificationKind.WEIGHT_TREND_ALERT]: {
    title: 'Your progress',
    body: `There is a new update on your progress. ${OPEN}`,
  },
  [NotificationKind.MISSED_CHECKIN]: {
    title: 'Check-in',
    body: `There is an update about check-ins. ${OPEN}`,
  },
  [NotificationKind.CHECKIN_SUBMITTED]: {
    title: 'New check-in',
    body: `A client sent a check-in. ${OPEN}`,
  },
  [NotificationKind.COACH_ALERT]: {
    title: 'Client update',
    body: `There is a new update about a client. ${OPEN}`,
  },
  [NotificationKind.BUILD_WEEK_DAY_UNLOCKED]: {
    title: 'Build Week',
    body: `A new day is ready for you. ${OPEN}`,
  },
  [NotificationKind.WORKOUT_ASSIGNED]: {
    title: 'New workout',
    body: `Your coach added a workout for you. ${OPEN}`,
  },
  // PLAN-DAYS-TELL-BE: the two approved lines (#DYN-E30), the same as in Notifications; no "Open the app", on purpose.
  [NotificationKind.WORKOUT_UPDATED]: {
    title: 'Workout updated',
    body: 'Your coach updated your workout.',
  },
  [NotificationKind.MEAL_PLAN_ASSIGNED]: {
    title: 'New meal plan',
    body: `Your coach added a meal plan for you. ${OPEN}`,
  },
  // MEAL-PLAN-NOTICE-BE: no plan, note or meal name (MPN-W1, MPN-W2).
  [NotificationKind.MEAL_PLAN_UPDATED]: {
    title: 'Meal plan updated',
    body: `Your coach updated your meal plan. ${OPEN}`,
  },
  // AUDIT-09-125: no content title, buyer name or amount on the lock screen.
  [NotificationKind.DRIP_RELEASED]: {
    title: 'New content',
    body: `New content from your coach is ready. ${OPEN}`,
  },
  [NotificationKind.COACH_NEW_PURCHASE]: {
    title: 'New purchase',
    body: `A client bought a package. ${OPEN}`,
  },
  // RENEWAL-BE: one line for every renewal step; no coach name on the lock screen.
  [NotificationKind.PLAN_RENEWAL]: {
    title: 'Your plan',
    body: 'Your plan has ended. Open the app to see your options.',
  },
};

// Owner 22a, 57 and ROMAN-CRISIS-ALERT: the lock-screen line of the Roman
// safety coach alerts (no name, no message), keyed by alert type. The title
// stays the coach-alert title. The stored alert text is the same line. The
// crisis alert reuses the urgent line.
/** #200-S1 op 1: the staff alert for a community text that matched Roman's crisis check. */
export const COMMUNITY_CRISIS_ALERT_KEY = 'community_crisis_text';
/** The inbox row's title (payload.title); the row opens nothing, so it says only what happened. */
export const COMMUNITY_CRISIS_ALERT_TITLE = 'Safety alert';

export const SAFETY_ALERT_PUSH_BODY: Readonly<Record<string, string>> = {
  roman_urgent_reply: 'Urgent safety alert for one of your clients. Open TGP to see details.',
  roman_eating_disorder_reply: 'Safety alert for one of your clients. Open TGP to see details.',
  roman_crisis_reply: 'Urgent safety alert for one of your clients. Open TGP to see details.',
  // FR-1152 (#172-5): the photo safety alert reuses the approved urgent line.
  community_photo_safety: 'Urgent safety alert for one of your clients. Open TGP to see details.',
  // #200-S1 op 1: staff, not a coach; no "tap" or "see details" while the row opens nothing. #203-E21: a normal
  // push (Mute all and quiet hours apply), so no "Urgent" (operator ruling, approved #203-E15).
  [COMMUNITY_CRISIS_ALERT_KEY]: 'Safety alert in the community. Open TGP to see it.',
};

// Owner 57d: the coach's inbox row for the same alerts (no name, no message).
export const SAFETY_ALERT_INBOX_BODY: Readonly<Record<string, string>> = {
  roman_urgent_reply: 'Urgent safety alert for one of your clients. Tap to see details.',
  roman_eating_disorder_reply: 'Safety alert for one of your clients. Tap to see details.',
  roman_crisis_reply: 'Urgent safety alert for one of your clients. Tap to see details.',
  community_photo_safety: 'Urgent safety alert for one of your clients. Tap to see details.',
  [COMMUNITY_CRISIS_ALERT_KEY]: 'Urgent safety alert in the community.',
};

// FR-1152R3 B1 (owner rule D): a public space's owner and team get their copy
// of a photo safety alert under these lines, since the poster may be nobody's
// client of theirs (wording rows SPACE-PUSH and SPACE-INBOX, owner rule 137-2).
export const SPACE_SAFETY_ALERT_PUSH_BODY =
  'Urgent safety alert in one of your spaces. Open TGP to see details.';
export const SPACE_SAFETY_ALERT_INBOX_BODY =
  'Urgent safety alert in one of your spaces. Tap to see details.';

/** The mobile route a safety alert's push and inbox row open: that one alert. */
export const COACH_SAFETY_ALERT_SCREEN = 'CoachSafetyAlert';

/** Owner 57d: the tap of a safety alert's push or inbox row opens that alert (ids only). */
export function safetyAlertTap(alertId: string): {
  actionScreen: string;
  actionParams: { alertId: string };
} {
  return { actionScreen: COACH_SAFETY_ALERT_SCREEN, actionParams: { alertId } };
}

/** A coach alert's inbox row and push open its client: this link plus the client id. */
export const COACH_CLIENT_LINK = 'tgp://coach/clients/';

/** A space copy's inbox row and push link its space instead: this plus the space id (FR-1152R3 B1). */
export const COACH_SPACE_ALERT_LINK = 'tgp://coach/space-alerts/';

// B-653-4: a client's move request keeps the booking_rescheduled kind, but
// nothing has moved until the coach approves.
const MOVE_REQUESTED_COPY: LockScreenCopy = {
  title: 'Time change requested',
  body: 'A client asked to move a session. Open the app to review.',
};

// SESSIONS-ROW-BE: a coach cancelled one session and all that follow.
const SEVERAL_CANCELLED_COPY: LockScreenCopy = {
  title: 'Sessions cancelled',
  body: 'Several of your sessions were cancelled. Open the app to see the details.',
};

// SESSIONS-REPEAT-BE: a coach booked, once or a row. Nobody asked, so nothing is "confirmed".
const COACH_BOOKED_COPY: Record<'one' | 'several', LockScreenCopy> = {
  one: {
    title: 'Session booked',
    body: 'Your coach booked a session with you. Open the app to see the details.',
  },
  several: {
    title: 'Sessions booked',
    body: 'Your coach booked sessions with you. Open the app to see the details.',
  },
};

const DEFAULT_COPY: LockScreenCopy = {
  title: 'TGP Fitness',
  body: `You have a new notification. ${OPEN}`,
};

/**
 * Booking context stored with a push (B-NOTIF-5), so a reminder's time is
 * rendered at the moment it is sent: a 24 h reminder deferred by quiet hours
 * still says "today" or "tomorrow" correctly, and the stored inbox row keeps
 * the absolute date (C-647-3). `otherPartyDisplayName` is accepted for older
 * rows but never rendered (B-692-1).
 */
export interface PushContext {
  sessionId?: string;
  scheduledAt?: string;
  newScheduledAt?: string;
  oldScheduledAt?: string;
  timeZone?: string | null;
  otherPartyDisplayName?: string;
  /** B-653-4: a booking_rescheduled push for a move that awaits approval. */
  moveRequested?: boolean;
  /** SESSIONS-ROW-BE: a booking_cancelled push for several sessions at once. */
  severalCancelled?: boolean;
  /** SESSIONS-REPEAT-BE: a booking_confirmed push for what the coach booked. */
  coachBooked?: 'one' | 'several';
  /** A coach_alert push for a Roman safety alert: its alert type. */
  safetyAlert?: string;
  /** ...and its CoachAlert id, which the tap opens (owner 57d). */
  alertId?: string;
  /** FR-1152R3 B1: that alert is a public space's copy (the space line). */
  spaceAlert?: true;
  /** SC-PUSH: a space chat push (fixed copy from a count and the space name; never a name or message text). */
  spacePush?: SpacePushContext;
}

function contextTime(context: PushContext | null | undefined): { at: Date; tz: string } | null {
  if (!context?.scheduledAt) return null;
  const tz = usableTimeZone(context.timeZone);
  const at = new Date(context.scheduledAt);
  if (!tz || Number.isNaN(at.getTime())) return null;
  return { at, tz };
}

/**
 * The lock-screen title and body for a push. `_inboxBody` is deliberately
 * ignored (B-692-1): inbox text can carry names, message text or health
 * details, so it never reaches a lock screen.
 */
export function lockScreenCopy(
  kind: string,
  _inboxBody: string,
  context?: PushContext | null,
  now: Date = new Date(),
): LockScreenCopy {
  if (kind === NotificationKind.COMMUNITY_MESSAGE_RECEIVED && context?.spacePush) {
    return spacePushCopy(context.spacePush);
  }
  if (kind === NotificationKind.BOOKING_RESCHEDULED && context?.moveRequested === true) {
    return MOVE_REQUESTED_COPY;
  }
  if (kind === NotificationKind.BOOKING_CANCELLED && context?.severalCancelled === true) {
    return SEVERAL_CANCELLED_COPY;
  }
  if (kind === NotificationKind.BOOKING_CONFIRMED && context?.coachBooked) {
    return COACH_BOOKED_COPY[context.coachBooked];
  }
  const safety = context?.safetyAlert;
  if (
    kind === NotificationKind.COACH_ALERT &&
    typeof safety === 'string' &&
    Object.prototype.hasOwnProperty.call(SAFETY_ALERT_PUSH_BODY, safety)
  ) {
    const body =
      context?.spaceAlert === true ? SPACE_SAFETY_ALERT_PUSH_BODY : SAFETY_ALERT_PUSH_BODY[safety];
    return { title: TEMPLATES[kind].title, body };
  }
  const timed = contextTime(context);
  if (timed && kind === NotificationKind.BOOKING_REMINDER_24H) {
    return {
      title: TEMPLATES[kind].title,
      body: `Your session is ${dayLabel(timed.at, timed.tz, now)} at ${formatClock(timed.at, timed.tz)}.`,
    };
  }
  if (timed && kind === NotificationKind.BOOKING_REMINDER_1H) {
    return {
      title: TEMPLATES[kind].title,
      body: `Your session starts at ${formatClock(timed.at, timed.tz)}.`,
    };
  }
  return TEMPLATES[kind] ?? DEFAULT_COPY;
}
