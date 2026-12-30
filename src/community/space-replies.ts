import { BadRequestException, ForbiddenException } from '@nestjs/common';
import type { CommunityCohort } from '@prisma/client';

/** COACH-SPACE-SETTINGS-BE: what a thread reply gets in a space whose coach turned Replies in threads off. */
export const REPLIES_OFF = { error: 'forbidden', code: 'community.space.replies_off' } as const;

/**
 * COACH-SPACE-SETTINGS-BE: one rule for every thread reply in a space (text and photo: CommunityMessagesService;
 * voice: CommunityVoiceService): with the space's replies off, nobody adds one, its coach included. The row layer
 * holds the same rule for direct writes (community_messages_space_replies_on, 20270502011876).
 */
export function assertSpaceTakesReplies(space: Pick<CommunityCohort, 'replies_enabled'>): void {
  if (space.replies_enabled === false) throw new ForbiddenException(REPLIES_OFF);
}

/**
 * THREADS-BE ("Also send to Everyone", not ticked): true when a send asks that its reply stands in the thread only. Left
 * out, a reply stands in the space's chat as well, as every build before sends it. Only a reply takes the field (400):
 * a first message always stands in its space.
 */
export function threadOnly(alsoToSpace: boolean | null | undefined, reply: boolean): boolean {
  if (alsoToSpace == null) return false;
  if (!reply) throw new BadRequestException(['also_to_space goes with parent_message_id']);
  return !alsoToSpace;
}
