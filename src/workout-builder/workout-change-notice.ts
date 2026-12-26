/**
 * PLAN-DAYS-TELL-BE (#DYN-E30): the one place a client is told that a coach changed the workout they do next. Whoever
 * writes a planned day calls tellWorkoutChange after the commit, with each workout it really changed and never waits.
 *  - Which: only a workout on the first day, from the client's today on, that has an open one; of two, the earlier.
 *  - One inbox row and one push, the same two lines, no name, note, exercise or day. A tap on either follows the link and
 *    opens that very workout (the push names no screen of its own: pushTapData).
 *  - At most one in WORKOUT_CHANGE_WINDOW_MS for one workout, and none while a push for it waits: that one says the
 *    same words, and a new one would put its own `was` over the older day it is compared with.
 *  - Asked again when the push goes out (workoutChangeStillDue, by held-push-source.ts).
 * The push worker loads this file, so it takes no service but as a type.
 */
import { Logger } from '@nestjs/common';
import { isDunningV2Enabled } from '../checkout/dunning-v2/dunning-v2.feature';
import { closedPieces, openWorkoutsWhere } from '../checkout/dunning-v2/unpaid-plan-pieces';
import { clientWeek } from '../coach/client-week';
import { ELIGIBLE_CLIENT, isDunningLockedOut } from '../engagement/workout-reminder-due';
import { NotificationKind } from '../notifications/notification-kind';
import type { NotificationsService } from '../notifications/notifications.service';
import { resolveRecipientTimeZone } from '../notifications/recipient-timezone';
import type { PrismaService } from '../prisma.service';
import { openFromToday, plannedDay } from '../workout/planned-day';
import { dayText } from './plan-day-edits';
import { parseAssignmentRows } from './plan-exercise-fields';

export const WORKOUT_CHANGE_WINDOW_MS = 10 * 60_000;
const TITLE = 'Workout updated';
const BODY = 'Your coach updated your workout.';
/** Open workouts read, earliest first: the first day is always among them. */
const OPEN_MAX = 200;

const logger = new Logger('WorkoutChangeNotice');

export interface WorkoutChange {
  clientId: string;
  /** The zone the week read finds for the client. */
  zone: string;
  /** Each workout this write changed, with its day before the change (dayText). */
  was: ReadonlyMap<string, string>;
}

/** Never throws; the log has the kind and the error's name only. */
export async function tellWorkoutChange(
  prisma: PrismaService,
  notifications: NotificationsService | undefined,
  { clientId, zone, was }: WorkoutChange,
): Promise<void> {
  if (!notifications) return;
  try {
    const { today, todayFrom, dayOf } = clientWeek(new Date(), zone);
    const open = await prisma.clientWorkoutAssignment.findMany({
      // UNPAID-PLAN-CLOSES-BE: a day that is closed to the client is not one they do next.
      where: {
        ...openFromToday(clientId, today, todayFrom),
        ...openWorkoutsWhere(await closedPieces(prisma, clientId)),
      },
      select: { id: true, scheduled_for: true },
      orderBy: [{ scheduled_for: 'asc' }, { id: 'asc' }],
      take: OPEN_MAX,
    });
    const days = open.map((a) => ({
      ...{ id: a.id, before: was.get(a.id) },
      day: plannedDay(a.scheduled_for, dayOf),
    }));
    const [first] = days.map((a) => a.day).sort();
    const changed = days.find((a) => a.day === first && a.before);
    if (!changed?.before) return;

    const link = `tgp://workouts/${changed.id}`;
    const since = new Date(Date.now() - WORKOUT_CHANGE_WINDOW_MS);
    const own = { user_id: clientId, kind: NotificationKind.WORKOUT_UPDATED };
    const told = await prisma.notification.findFirst({
      where: { ...own, deep_link: link, created_at: { gte: since } },
      select: { id: true },
    });
    const waits = await prisma.pushOutbox.findFirst({
      where: { user_id: clientId, collapse_key: `${own.kind}:${link}`, status: 'pending' },
      select: { id: true },
    });
    if (told || waits) return;

    await notifications.createNotification({
      user_id: clientId,
      kind: NotificationKind.WORKOUT_UPDATED,
      body: BODY,
      deep_link: link,
      channel: 'inapp',
      payload: { title: TITLE },
    });
    await notifications.sendPush({
      user_id: clientId,
      kind: NotificationKind.WORKOUT_UPDATED,
      body: BODY,
      deep_link: link,
      context: { workoutUpdated: { assignmentId: changed.id, was: changed.before } },
    });
  } catch (err) {
    const error = err instanceof Error ? err.name : 'unknown';
    logger.warn(`workout notice skipped: kind=${NotificationKind.WORKOUT_UPDATED} error=${error}`);
  }
}

export type ChangeDb = Pick<
  PrismaService,
  | 'clientWorkoutAssignment'
  | 'dunningState'
  | 'clientPurchase'
  | 'scheduledDrop'
  | 'notificationPreferences'
  | 'coachProfile'
  | 'coachingSession'
  | 'user'
>;

/**
 * Whether a push about a changed workout still has something to show: it is this client's, open and not of a day that
 * is over, its day differs from the one before the change, and the client can open it (a live student, not locked out
 * for a payment, the workout reminder's own two checks; and not a day of a plan closed for want of payment). A failed
 * read throws.
 */
export async function workoutChangeStillDue(
  prisma: ChangeDb,
  clientId: string,
  { assignmentId, was }: { assignmentId: string; was: string },
  now: Date,
): Promise<boolean> {
  const workout = await prisma.clientWorkoutAssignment.findFirst({
    where: {
      ...{ id: assignmentId, client_id: clientId, completed_at: null, skipped_at: null },
      ...openWorkoutsWhere(await closedPieces(prisma, clientId, now)),
      client: ELIGIBLE_CLIENT,
    },
    select: {
      ...{ scheduled_for: true, client_note: true },
      snapshot: { select: { exercises_json: true } },
    },
  });
  if (!workout) return false;
  const zone = (await resolveRecipientTimeZone(prisma, clientId)) ?? 'America/Los_Angeles';
  const { today, dayOf } = clientWeek(now, zone);
  if (plannedDay(workout.scheduled_for, dayOf) < today) return false;
  const rows = parseAssignmentRows(workout.snapshot?.exercises_json);
  if (dayText(rows, workout.client_note) === was) return false;
  return !(isDunningV2Enabled() && (await isDunningLockedOut(prisma, clientId)));
}
