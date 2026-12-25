import { ForbiddenException } from '@nestjs/common';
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
