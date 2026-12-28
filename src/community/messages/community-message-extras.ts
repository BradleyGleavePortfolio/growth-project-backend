import type { CommunityCohort, CommunityMessage } from '@prisma/client';
import { countedReactions } from '../../common/count-rule';
import { type CommunityReactionSummary, summariseReactions } from '../dto/community-reaction.dto';
import type { CommunitySafetyService } from '../safety/community-safety.service';
import type { CommunityMessagesRepository } from './community-messages.repository';

/** CHAT-REACTIONS-READ-BE: what a read shows under a space message. */
export interface MessageExtras {
  reactions: CommunityReactionSummary[];
  reply_count: number;
  last_reply_at: string | null;
}

/**
 * CHAT-REACTIONS-READ-BE: the reactions and the replies under each message of one page of a space, as `viewerId`
 * may count them. A reaction or a reply by someone in a block with the viewer either way, banned from the community
 * or gone from it adds nothing: no number and no time. That is the count rule (common/count-rule.ts) the answer of a
 * tap uses, asked here once for each person on the page, so the two always show the same number. A deleted or
 * removed message has no reactions and no replies, and only a thread's first message has replies.
 * Two table reads and one pass of the count rule, whatever the size of the page.
 */
export async function messageExtras(
  repo: Pick<CommunityMessagesRepository, 'reactionsFor' | 'repliesTo'>,
  safety: Pick<CommunitySafetyService, 'filterBlocked'>,
  viewerId: string,
  space: Pick<CommunityCohort, 'id' | 'workspace_id'>,
  rows: readonly CommunityMessage[],
): Promise<(m: CommunityMessage) => MessageExtras> {
  const live = rows.filter((m) => !m.deleted_at);
  const [reactions, replies] = await Promise.all([
    repo.reactionsFor(live.map((m) => m.id)),
    repo.repliesTo(
      space.id,
      live.filter((m) => !m.parent_message_id),
    ),
  ]);
  const people = new Set([...reactions.map((r) => r.user_id), ...replies.map((r) => r.sender_id)]);
  const kept = await countedReactions(
    safety,
    viewerId,
    [...people].map((user_id) => ({ user_id })),
    () => [space.workspace_id, space.id],
  );
  const counted = new Set(kept.map((p) => p.user_id));
  return (m) => {
    const mine = reactions.filter((r) => r.target_id === m.id && counted.has(r.user_id));
    const thread = replies.filter((r) => r.parent_message_id === m.id && counted.has(r.sender_id));
    const times = thread.flatMap((r) => r._max.created_at?.toISOString() ?? []).sort();
    return {
      reactions: summariseReactions(mine, viewerId),
      reply_count: thread.reduce((n, r) => n + r._count._all, 0),
      last_reply_at: times[times.length - 1] ?? null,
    };
  };
}
