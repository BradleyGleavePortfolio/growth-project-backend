import { Injectable, Logger } from '@nestjs/common';
import { NotificationsService } from '../notifications.service';
import { NotificationKind } from '../notification-kind';
import { dunningErrorCode } from '../../checkout/dunning-v2/dunning-v2.safe-error';
import {
  COACH_CLIENT_LINK,
  COACH_SPACE_ALERT_LINK,
  SAFETY_ALERT_INBOX_BODY,
  SAFETY_ALERT_PUSH_BODY,
  SPACE_SAFETY_ALERT_INBOX_BODY,
  safetyAlertTap,
} from '../push/lock-screen-copy';
import { MUTE_ALL_PASS } from '../push/push-preferences';

export interface CoachAlertNotificationPayload {
  /** The coach user ID to notify. */
  coachId: string;
  /** Alert ID from the CoachAlert table for reference. */
  alertId: string;
  /** The alert type string, e.g. 'risk_red_transition' | 'consecutive_misses' */
  alertType: string;
  /** Pre-formatted message string from CoachAlert.message. */
  message: string;
  /** Severity: 'info' | 'warning' | 'critical' */
  severity: string;
  /** Client user ID for deep-link routing. */
  clientUserId?: string;
  /** FR-1154 (owner #171-3): a money alert (the Day 7 payment alert); its push passes Mute all. */
  money?: true;
  /** FR-1192R2: the dunning cycle a payment alert is about; its held push is not sent once that cycle ended. */
  dunning?: { stateId: string; cycleKey?: string };
  /** FR-1152R3 B1: a leader's copy of a community safety alert: its place, as its link names it (placeCopyOf). */
  place?: string;
}

export type CoachAlertTransport = 'sent' | 'skipped' | 'failed';

export interface CoachAlertDelivery {
  /** The durable in-app feed row ('skipped' when its switch is off or not asked for). */
  inapp: CoachAlertTransport;
  /** The device push, queued in the push outbox (skipped when not asked for). */
  push: CoachAlertTransport;
  /** Why a push was not delivered (B-687-3); sendPush's outbox owns retries. */
  pushCode?: string;
}

/** Caller display copy (C-687-7); the lock screen keeps sendPush's quiet copy. */
export type VerifiedCoachPush = { title: string; body: string };

/**
 * CoachAlertEmitter — mirrors a CoachAlert row into the notification inbox.
 *
 * The CoachAlert table (Phase 6B) is the source of truth; this emitter
 * creates a Notification row so the coach inbox (GET /notifications) shows
 * the alert alongside message and milestone notifications in a unified feed.
 *
 * The device push goes through NotificationsService.sendPush (C-643-2).
 *
 * Called fire-and-forget from CoachAlertsService.createAlert: `emit` never
 * throws. B-688-3 (Sol): it reports each transport's real result, so a
 * caller that keeps a delivery receipt (dunning v2) records a failed write
 * or push as failed and retries only that transport (`only`).
 */
@Injectable()
export class CoachAlertEmitter {
  private readonly logger = new Logger(CoachAlertEmitter.name);

  constructor(private readonly notifications: NotificationsService) {}

  async emit(
    payload: CoachAlertNotificationPayload,
    only: { inapp?: boolean; push?: boolean } = {},
    _verifiedPush?: VerifiedCoachPush,
  ): Promise<CoachAlertDelivery> {
    const { coachId, alertId, alertType, message, severity, clientUserId } = payload;
    // A safety alert (owner 57d): the inbox row and the push open that alert;
    // each has its own fixed line. Neither carries a name or the client's
    // message. FR-1152R3 B1: a leader's copy links its place and has the space
    // lines, as its reader may not coach the client.
    const safety = Object.prototype.hasOwnProperty.call(SAFETY_ALERT_PUSH_BODY, alertType);
    const place = safety ? payload.place : undefined;
    const deepLink = place
      ? `${COACH_SPACE_ALERT_LINK}${place}`
      : clientUserId
        ? `${COACH_CLIENT_LINK}${clientUserId}`
        : 'tgp://coach/alerts';
    // Owner 57q: a critical safety alert's push goes out at once, even in quiet
    // hours. FR-1154: read from the alert's severity, so a new safety type
    // cannot lose its sound. Each safety push has its own dedupe key: one push
    // per alert, never folded into another push for the same client and never
    // taken over by one while it waits. A safety push passes Mute all by its
    // context (owner #168-18; muteAllStops).
    const urgent = safety && severity === 'critical';
    // QUIET-ZERO: every other alert is found by a sweep of TGP's own (the nightly risk run, payments), not by an act of
    // a moment ago: its push keeps to the coach's day (`daytime`).
    const out: CoachAlertDelivery = { inapp: 'skipped', push: 'skipped' };
    if (only.inapp !== false) {
      try {
        // null: the coach turned this kind's in-app switch off (not a failure).
        const created = await this.notifications.createNotification({
          user_id: coachId,
          kind: NotificationKind.COACH_ALERT,
          body: place
            ? SPACE_SAFETY_ALERT_INBOX_BODY
            : safety
              ? SAFETY_ALERT_INBOX_BODY[alertType]
              : message.slice(0, 160),
          payload: {
            alertId,
            alertType,
            severity,
            clientUserId,
            ...(safety ? safetyAlertTap(alertId) : {}),
          },
          deep_link: deepLink,
          channel: 'inapp',
        });
        out.inapp = created ? 'sent' : 'skipped';
      } catch (err) {
        out.inapp = 'failed';
        this.warn('inapp', alertId, err);
      }
    }
    if (only.push !== false) {
      // C-643-2: one device push with quiet lock-screen copy (the alert
      // text can carry client detail, so it stays in the inbox row), gated
      // by the coach_alert_push preference, through the push stack's one
      // sender. It writes no second `push` inbox row. The outbox it queues
      // into retries delivery itself; null = suppressed by a preference or
      // not wired. The caller's display copy is not put on the lock screen.
      try {
        const queued = await this.notifications.sendPush({
          user_id: coachId,
          kind: NotificationKind.COACH_ALERT,
          body: message.slice(0, 160),
          deep_link: deepLink,
          ...(safety
            ? {
                context: {
                  safetyAlert: alertType,
                  alertId,
                  ...(place ? { spaceAlert: true as const } : {}),
                },
                dedupe_key: `coach_alert:${alertId}`,
              }
            : payload.money
              ? {
                  context: {
                    ...MUTE_ALL_PASS,
                    ...(payload.dunning ? { dunning: payload.dunning } : {}),
                    daytime: true as const,
                  },
                  // FR-1192R2: one that is dropped when its cycle ends never
                  // folds another alert about the client into it.
                  ...(payload.dunning ? { dedupe_key: `coach_alert:${alertId}` } : {}),
                }
              : { context: { daytime: true as const } }),
          ...(urgent ? { urgent: true } : {}),
        });
        out.push = queued ? 'sent' : 'skipped';
      } catch (err) {
        out.push = 'failed';
        this.warn('push', alertId, err);
      }
    }
    return out;
  }

  /** The alert's id and a closed error code only, no person's id: a message or class name can carry user text. */
  private warn(step: string, alertId: string, err: unknown): void {
    this.logger.warn(
      `CoachAlertEmitter ${step} failed for alert=${alertId} error=${dunningErrorCode(err)}`,
    );
  }
}
