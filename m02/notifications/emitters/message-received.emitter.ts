import { Injectable, Logger } from '@nestjs/common';
import { NotificationsService } from '../notifications.service';
import { NotificationKind } from '../notification-kind';

export interface MessageReceivedPayload {
  /** The sender's display name — used in the notification body. */
  senderName: string;
  /** Thread ID for deep-link routing. */
  threadId?: string;
  /**
   * PF-3-BE (KG-HELD-BLOCK-MESSAGE): the sender. A push held for quiet hours
   * is not sent once either side has blocked the other.
   */
  senderId?: string;
  /** FR-1192 (R1): the coach a team member's broadcast speaks for: a block with them stops it too. */
  alsoUserId?: string;
  /** FR-1192 (R1): the thread, when its sender read the reader's mute: a mute while it waited stops it. */
  coachThread?: { coachId: string; clientId: string };
}

/**
 * MessageReceivedEmitter — fires when a coach → client message is delivered.
 *
 * Privacy note: only the sender's name is included in the notification body.
 * No message content, no PII from other users, no financial or body data.
 *
 * Called fire-and-forget from MessagingService.sendMessage.
 */
@Injectable()
export class MessageReceivedEmitter {
  private readonly logger = new Logger(MessageReceivedEmitter.name);

  constructor(private readonly notifications: NotificationsService) {}

  async emit(recipientUserId: string, payload: MessageReceivedPayload): Promise<void> {
    try {
      const body = `New message from ${payload.senderName}`.slice(0, 160);
      const deepLink = payload.threadId ? `tgp://messages/${payload.threadId}` : 'tgp://messages';

      await this.notifications.createNotification({
        user_id: recipientUserId,
        kind: NotificationKind.MESSAGE_RECEIVED,
        body,
        payload: {
          senderName: payload.senderName,
          threadId: payload.threadId,
          // ACCOUNT-DATA-BE: the sender's id, so the deletion of their account finds
          // this row. A client's own message already names them by its thread.
          ...(payload.senderId && payload.senderId !== payload.threadId
            ? { senderId: payload.senderId }
            : {}),
        },
        deep_link: deepLink,
        channel: 'inapp',
      });

      // C-643-2: one inbox row (above) plus a device push with quiet
      // lock-screen copy; no second `push` inbox row.
      await this.notifications.sendPush({
        user_id: recipientUserId,
        kind: NotificationKind.MESSAGE_RECEIVED,
        body,
        deep_link: deepLink,
        // COACH-ROW-CHAT-BE (owner 203-D4): the thread is the client, so a
        // recipient who is not the thread's client is that client's coach;
        // their push names the client by the link's own id (never a name).
        ...(payload.threadId && payload.threadId !== recipientUserId
          ? { tap_client_id: payload.threadId }
          : {}),
        ...(payload.senderId
          ? {
              context: {
                otherUserId: payload.senderId,
                ...(payload.alsoUserId ? { alsoUserId: payload.alsoUserId } : {}),
                ...(payload.coachThread ? { coachThread: payload.coachThread } : {}),
              },
            }
          : {}),
      });
    } catch (err) {
      this.logger.warn(
        `MessageReceivedEmitter failed for user=${recipientUserId}: ${(err as Error).message}`,
      );
    }
  }
}
