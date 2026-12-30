/**
 * Sol B-2 (FR-1138): a space push that waited in the outbox (quiet hours, the burst cap, a retry) is planned
 * again for its reader at the moment of sending, with the reads messageStored and readers() make at enqueue
 * (community-space-push.service.ts): the space switch is still on (Sol C2, FR-1138R5: switching it off drops what
 * waited), the message is still a chat message of the space by the same sender, the message still reads in the
 * space (Sol B1, FR-1138R5: rowsByAuthorsWhoStay, the rule of GET .../messages/:id and the unread count, so a sender
 * moved to another coach or banned has left it, except in a public space or with a helper row), the reader may
 * still read the space (app.community_can_access, so no ban), neither blocks the other (owner 10-22: hide ALL
 * messaging), and planSpacePush still gives this reader the same kind under their setting now. A row without the
 * source ids is not sent. LEAVE-MUTE-PUSH (owner D2): nor is one for a space the reader left since, or for a
 * reply in a thread they muted or left since (a High alert: only a thread they left, FR-1168R2 B1)
 * (community_space_reads.left_at, community_thread_prefs; the reads readers() makes at enqueue). Kept apart from that service so the push worker does not import it (it imports
 * NotificationsService, which imports the worker).
 */
import type { PrismaService } from '../../prisma.service';
import { canEnterSpace, fullNamesFor, rowsByAuthorsWhoStay } from '../community-space-access';
import { memberName, savedNameOrNull } from '../member-display-name';
import { notifySettingOf, spaceUnreadCounts } from '../space-reads/community-space-reads.service';
import { mentionsOn } from '../messages/community-message-mentions';
import { planSpacePush, spacePushOn, type SpacePushContext } from './space-push-policy';

/** FR-1168: the thread states that stop a reply push (community_thread_prefs; THREAD_STATES in
 *  community-leave-mute.service.ts). A 'followed' row is a mute or leave undone: its replies push again. */
export const QUIET_THREAD = ['muted', 'left'] as const;

/** FR-1168R2 B1 (LS-1168R1 B1; plan 9.2 R3 and 9.5, owner #168-18): the thread states that keep this message from
 *  the reader. A muted thread stops its replies, never the coach's High alert; a thread they left stays silent,
 *  High alerts too. Used at enqueue (readers()) and at sending (spacePushDropReason), so both decide alike. */
export const quietThreadStates = (
  highAlert: boolean,
): ReadonlyArray<(typeof QUIET_THREAD)[number]> => (highAlert ? ['left'] : QUIET_THREAD);

export type SpacePushDropReason =
  | 'switched-off'
  | 'no-source'
  | 'message-gone'
  | 'sender-left'
  | 'no-access'
  | 'blocked'
  | 'left-space'
  | 'thread-off'
  | 'not-planned';

/** #168-14: the sender's name as `userId` sees it in the space now (memberName); undefined when none is stored, or only
 *  an address. Asked at enqueue and again at sending (NAMES-OPT-IN), so a push that waited follows what the sender chose meanwhile. */
export async function senderNameNow(
  prisma: PrismaService,
  userId: string,
  cohortId: string,
  senderId: string,
): Promise<string | undefined> {
  const [sender, space] = await Promise.all([
    prisma.user.findUnique({ where: { id: senderId }, select: { name: true } }),
    prisma.communityCohort.findUnique({ where: { id: cohortId }, select: { workspace_id: true } }),
  ]);
  if (!space || !savedNameOrNull(sender?.name, true)) return undefined;
  const full = await fullNamesFor(prisma, userId, space.workspace_id, [[cohortId, senderId]]);
  return memberName(sender?.name, full(cohortId, senderId));
}

/** Why this space push must not go to `userId` now, or null when it still would be planned. */
export async function spacePushDropReason(
  prisma: PrismaService,
  userId: string,
  p: SpacePushContext,
  now: Date,
): Promise<SpacePushDropReason | null> {
  if (!spacePushOn()) return 'switched-off';
  const senderId = p.senderId;
  if (!p.messageId || !senderId) return 'no-source';
  const m = await prisma.communityMessage.findFirst({
    where: {
      id: p.messageId,
      sender_id: senderId,
      cohort_id: p.cohortId,
      scope: 'cohort',
      plan_context_type: null,
      deleted_at: null,
    },
    select: { workspace_id: true, parent_message_id: true, high_alert: true },
  });
  if (!m) return 'message-gone';
  const [parent, stays, open, blocks, row, cohort, thread, named] = await Promise.all([
    m.parent_message_id
      ? prisma.communityMessage.findFirst({
          where: {
            id: m.parent_message_id,
            cohort_id: p.cohortId,
            scope: 'cohort',
            deleted_at: null,
          },
          select: { sender_id: true },
        })
      : null,
    rowsByAuthorsWhoStay(
      prisma,
      userId,
      [p.cohortId],
      () => senderId,
      (c) => [m.workspace_id, c],
    ),
    canEnterSpace(prisma, p.cohortId, userId),
    prisma.userBlock.count({
      where: {
        OR: [
          { blocker_id: senderId, blocked_id: userId },
          { blocker_id: userId, blocked_id: senderId },
        ],
      },
    }),
    prisma.communitySpaceRead.findFirst({
      where: { cohort_id: p.cohortId, user_id: userId },
      select: { notify_mode: true, silenced_until: true, left_at: true },
    }),
    prisma.communityCohort.findUnique({ where: { id: p.cohortId }, select: { kind: true } }),
    // Replies are one level deep, so the message replied to is the thread's first message.
    m.parent_message_id
      ? prisma.communityThreadPref.findFirst({
          where: {
            user_id: userId,
            thread_message_id: m.parent_message_id,
            state: { in: [...quietThreadStates(m.high_alert)] },
          },
          select: { state: true },
        })
      : null,
    // COMMUNITY-MENTIONS-BE: a mention push is still due only while the message names the person (switch on).
    p.kind === 'mention' && mentionsOn()
      ? prisma.communityMessageMention.findFirst({
          where: { message_id: p.messageId, user_id: userId },
          select: { user_id: true },
        })
      : null,
  ]);
  if (stays.length === 0) return 'sender-left';
  if (!open || !cohort) return 'no-access';
  if (blocks > 0) return 'blocked';
  if (row?.left_at) return 'left-space';
  if (thread) return 'thread-off';
  const { effective_mode } = notifySettingOf(cohort, row, now);
  const unread =
    p.kind === 'unread' && effective_mode === 'all'
      ? ((await spaceUnreadCounts(prisma, userId, [p.cohortId])).get(p.cohortId) ?? 0)
      : 0;
  const [again] = planSpacePush(
    {
      senderId,
      repliedToId: parent?.sender_id ?? null,
      highAlert: m.high_alert,
      mentioned: named ? [userId] : [],
    },
    [{ userId, effectiveMode: effective_mode, unread }],
  );
  return again?.kind === p.kind ? null : 'not-planned';
}
