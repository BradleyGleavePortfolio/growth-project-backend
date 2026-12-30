import { Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { NotificationKind } from '../notifications/notification-kind';
import type { NotificationsService } from '../notifications/notifications.service';
import {
  CLIENT_FLAGGED_ALERT,
  COACH_CLIENT_LINK,
  SAFETY_ALERT_PUSH_BODY,
  flaggedClientTap,
} from '../notifications/push/lock-screen-copy';
import type { PrismaService } from '../prisma.service';

const logger = new Logger('FlaggedClientAlert');
const NOTE_TYPE = 'onboarding_screening_review';

/** Owner decision 61a, exact wording. Names no screening answer. */
export const FLAGGED_JOIN_ALERT_BODY =
  'A client who just joined you was flagged for extra care in their consultation. Please review their answers before their first session.';

/**
 * The payload of both flag alerts (this one and the coached completion alert
 * in onboarding.service.ts): the notification center routes a tap by
 * actionScreen/actionParams, so a tap opens the client's consultation answers.
 */
export function flaggedClientPayload(clientId: string): Prisma.InputJsonObject {
  return {
    type: NOTE_TYPE,
    client_id: clientId,
    ...flaggedClientTap(clientId),
  };
}

/** The two tables the alert reads and writes, inside the join's transaction. */
export interface FlaggedJoinTx {
  clientOnboardingIntake?: Pick<Prisma.TransactionClient['clientOnboardingIntake'], 'findUnique'>;
  notification?: Pick<Prisma.TransactionClient['notification'], 'create'>;
}

/**
 * Owner decision 61a: a client with no coach whose consultation was flagged
 * for extra care alerts nobody at completion. When they later join a coach,
 * that coach gets ONE in-app alert, linked to the client so a tap opens their
 * consultation answers (the coach can read them from the join on).
 *
 * Call it inside the join's transaction, only when that write made `coachId`
 * the client's coach: a replayed or refused join writes nothing, so nothing is
 * sent again, and a rolled-back join takes the alert with it. The body names
 * no screening answer.
 *
 * Returns true when the alert was written: call pushFlaggedClientAlert then,
 * after the commit.
 */
export async function alertCoachOfFlaggedJoinTx(
  tx: FlaggedJoinTx,
  clientId: string,
  coachId: string,
): Promise<boolean> {
  // Unit-test doubles that model neither table (a Prisma client always has both).
  if (!tx.clientOnboardingIntake || !tx.notification) return false;
  const intake = await tx.clientOnboardingIntake.findUnique({
    where: { client_id: clientId },
    select: { completed_at: true, screening_flagged_at: true },
  });
  if (!intake?.completed_at || !intake.screening_flagged_at) return false;
  await tx.notification.create({
    data: {
      user_id: coachId,
      kind: NotificationKind.COACH_ALERT,
      channel: 'inapp',
      body: FLAGGED_JOIN_ALERT_BODY,
      payload: flaggedClientPayload(clientId),
    },
  });
  return true;
}

/**
 * FLAG-PUSH-BE (#CABO-E20: the coach knows before any further interactions):
 * the phone notice of a flag note, on every way one is written. Call it after
 * the commit that wrote the note and do not wait for it: it never throws, so it
 * cannot hold up or undo a sign-up, a join or a payment.
 *
 * It is a safety alert by the switch the others use (context.safetyAlert): it
 * passes Mute all, and being urgent it does not wait for 08:00. The lock screen
 * has the general "Client update" line: no health word, no answer, no reason.
 *
 * Once per client and coach: a coach who has an earlier note about this client
 * (they left and came back) gets no second notice, and none is sent when there
 * is no note (a rolled-back join). If that read fails the coach is told all the
 * same; the push queue then still refuses a second one for 30 days.
 */
export async function pushFlaggedClientAlert(
  prisma: Pick<PrismaService, 'notification'>,
  notifications: NotificationsService | undefined,
  coachId: string,
  clientId: string,
): Promise<void> {
  if (!notifications) return;
  try {
    if (!(await hasOneNote(prisma, coachId, clientId))) return;
    await notifications.sendPush({
      user_id: coachId,
      kind: NotificationKind.COACH_ALERT,
      body: SAFETY_ALERT_PUSH_BODY[CLIENT_FLAGGED_ALERT],
      deep_link: `${COACH_CLIENT_LINK}${clientId}`,
      tap_client_id: clientId,
      context: { safetyAlert: CLIENT_FLAGGED_ALERT },
      dedupe_key: `${CLIENT_FLAGGED_ALERT}:${clientId}`,
      urgent: true,
    });
  } catch (err) {
    logger.warn(`phone notice not queued: error=${errorName(err)}`);
  }
}

/** This coach has the note just written about this client, and no earlier one. A failed read counts as yes. */
async function hasOneNote(
  prisma: Pick<PrismaService, 'notification'>,
  coachId: string,
  clientId: string,
): Promise<boolean> {
  try {
    const notes = await prisma.notification.findMany({
      where: {
        user_id: coachId,
        kind: NotificationKind.COACH_ALERT,
        AND: [
          { payload: { path: ['type'], equals: NOTE_TYPE } },
          { payload: { path: ['client_id'], equals: clientId } },
        ],
      },
      select: { id: true },
      take: 2,
    });
    return notes.length === 1;
  } catch (err) {
    logger.warn(`earlier notes not read, the coach is told: error=${errorName(err)}`);
    return true;
  }
}

function errorName(err: unknown): string {
  return err instanceof Error ? err.name : 'unknown';
}
