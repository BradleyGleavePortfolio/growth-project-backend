import type { PrismaService } from '../prisma.service';
import { effectiveLock } from '../checkout/dunning-v2/dunning-effective-access';
import { isDunningV2Enabled } from '../checkout/dunning-v2/dunning-v2.feature';
import { closedPieces, openWorkoutsWhere } from '../checkout/dunning-v2/unpaid-plan-pieces';
import { dateFromKey } from './workout-reminder.policy';

// FR-1192R3 (F2): the workout reminder's own send checks, in one place, so
// the sender (WorkoutReminderService.processClient) and the push worker (a
// reminder that waited for the burst cap) ask the same questions.

const DAY_MS = 86_400_000;

/** The eligibility predicate, shared by the page filter and the send-time checks. */
export const ELIGIBLE_CLIENT = {
  deleted_at: null,
  deletion_scheduled_at: null,
  role: 'student',
} as const;

export type WorkoutDb = Pick<
  PrismaService,
  | 'clientOnboardingIntake'
  | 'user'
  | 'clientWorkoutAssignment'
  | 'workoutSession'
  | 'dunningState'
  | 'clientPurchase'
  | 'scheduledDrop'
>;

/** The day's plan workouts that are not skipped, and that the client can open (closedPieces), earliest first. */
export async function dayAssignments(
  prisma: WorkoutDb,
  clientId: string,
  dayStart: Date,
): Promise<Array<{ id: string; completed_at: Date | null }>> {
  return prisma.clientWorkoutAssignment.findMany({
    where: {
      client_id: clientId,
      scheduled_for: { gte: dayStart, lt: new Date(dayStart.getTime() + DAY_MS) },
      skipped_at: null,
      ...openWorkoutsWhere(await closedPieces(prisma, clientId)),
    },
    select: { id: true, completed_at: true },
    orderBy: { scheduled_for: 'asc' },
  });
}

/**
 * Why the day's reminder must not go, or null when it may: already trained
 * (a plan workout completed, or a workout logged that day), the client waits
 * for their physician's OK (waitsForPhysician), or in the Day-10
 * dunning lockout (only with FEATURE_DUNNING_V2 on; workouts answer 403
 * LOCKED_DUNNING then, so a reminder would open a locked screen).
 */
export async function workoutReminderSkip(
  prisma: Omit<WorkoutDb, 'user' | 'scheduledDrop'>,
  clientId: string,
  dayStart: Date,
  assignments: ReadonlyArray<{ completed_at: Date | null }>,
): Promise<'already_logged' | 'not_due' | 'locked_out' | null> {
  if (assignments.some((a) => a.completed_at !== null)) return 'already_logged';
  const logged = await prisma.workoutSession.findFirst({
    where: { user_id: clientId, date: dayStart },
    select: { id: true },
  });
  if (logged) return 'already_logged';
  if (await waitsForPhysician(prisma, clientId)) return 'not_due';
  if (isDunningV2Enabled() && (await isDunningLockedOut(prisma, clientId))) return 'locked_out';
  return null;
}

/**
 * OK-KEPT: a client with a yes among the health questions is told to start once their physician gives the OK, so nothing
 * tells them to train before they have said that it is there. Version 13 and older keep that word on the phone and never
 * send it: there a workout done since the questions shows that the client has begun, and the reminders go on.
 */
async function waitsForPhysician(
  prisma: Pick<WorkoutDb, 'clientOnboardingIntake' | 'clientWorkoutAssignment' | 'workoutSession'>,
  clientId: string,
): Promise<boolean> {
  const intake = await prisma.clientOnboardingIntake.findUnique({
    where: { client_id: clientId },
    select: { completed_at: true, screening_any_yes: true, physician_ok_at: true },
  });
  if (!intake?.completed_at || !intake.screening_any_yes || intake.physician_ok_at) return false;
  const since = { gt: intake.completed_at };
  const [written, finished] = await Promise.all([
    prisma.workoutSession.findFirst({
      where: { user_id: clientId, created_at: since },
      select: { id: true },
    }),
    prisma.clientWorkoutAssignment.findFirst({
      where: { client_id: clientId, completed_at: since },
      select: { id: true },
    }),
  ]);
  return !written && !finished;
}

/**
 * The question of DunningLockoutGuard and of GET /v1/checkout/dunning: locked at Day 10 with no other live package. A
 * lock another package waives silences nothing (UNPAID-PLAN-CLOSES-BE): that package's workouts are still due.
 */
export async function isDunningLockedOut(
  prisma: Pick<WorkoutDb, 'dunningState' | 'clientPurchase'>,
  clientId: string,
): Promise<boolean> {
  return (await effectiveLock(prisma, clientId)).locked;
}

/**
 * A workout reminder that waited (the burst cap) goes only while its sender
 * would still send it: the client is still an eligible client, the plan
 * workout it named is still scheduled for them that day (not skipped or
 * moved), and workoutReminderSkip says nothing. A failed read throws.
 */
export async function workoutReminderStillDue(
  prisma: WorkoutDb,
  clientId: string,
  held: { localDate: string; assignmentId?: string },
): Promise<boolean> {
  const live = await prisma.user.findFirst({
    where: { id: clientId, ...ELIGIBLE_CLIENT },
    select: { id: true },
  });
  if (!live) return false;
  const dayStart = dateFromKey(held.localDate);
  const assignments = await dayAssignments(prisma, clientId, dayStart);
  if (held.assignmentId && !assignments.some((a) => a.id === held.assignmentId)) return false;
  return (await workoutReminderSkip(prisma, clientId, dayStart, assignments)) === null;
}
