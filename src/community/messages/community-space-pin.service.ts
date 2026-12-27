import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { CommunityCohort, CommunityMessage, Prisma, User } from '@prisma/client';
import { PrismaService } from '../../prisma.service';
import { excerptOf } from '../activity/community-activity.dto';
import { CommunityAccessService } from '../community-access.service';
import { placeOf } from '../community-space-access';
import type { SpacePin } from '../dto/community-space-pin.dto';
import { CommunitySafetyService } from '../safety/community-safety.service';

const NOT_FOUND = { error: 'not_found', code: 'community.message.not_found' } as const;

/** A message a pin may hold: live, in the space's chat, and not a reply. */
const LIVE_FIRST = {
  scope: 'cohort',
  parent_message_id: null,
  plan_context_type: null,
  deleted_at: null,
} as const;

/** What a coach's own message may carry besides its words: a title, and the space's pin (CHAT-PIN-BE). */
export interface CoachExtras {
  title?: string | null;
  pin?: boolean;
}

/** A space's pin and its message, which is live and a first message of that space whenever this is returned. */
export interface PinnedMessage {
  pinned_at: Date;
  message: Pick<
    CommunityMessage,
    'id' | 'workspace_id' | 'cohort_id' | 'sender_id' | 'kind' | 'title' | 'body'
  >;
}

/**
 * The pin of a space as stored, or null. The caller filters it for its reader by the message's author
 * (CommunitySafetyService.filterBlocked with the space as place), then answers pinView.
 */
export async function pinOf(
  prisma: PrismaService,
  cohortId: string,
): Promise<PinnedMessage | null> {
  const pin = await prisma.communitySpacePin.findUnique({ where: { cohort_id: cohortId } });
  if (!pin) return null;
  const at = pin.message_created_at;
  const message = await prisma.communityMessage.findFirst({
    where: {
      id: pin.message_id,
      // The partition key, so only one partition is read; the column keeps microseconds, a Date does not.
      created_at: { gte: at, lt: new Date(at.getTime() + 1) },
      cohort_id: cohortId,
      ...LIVE_FIRST,
    },
    select: {
      id: true,
      workspace_id: true,
      cohort_id: true,
      sender_id: true,
      kind: true,
      title: true,
      body: true,
    },
  });
  return message && { pinned_at: pin.pinned_at, message };
}

/** The author and place a pin is filtered by. */
export const pinAuthor = (p: PinnedMessage): string => p.message.sender_id;
export const pinPlace = (p: PinnedMessage) => placeOf(p.message);

/** The pin as every read answers it, or null; the excerpt is cut as Activity cuts it. */
export function pinView(pin: PinnedMessage | null | undefined): SpacePin | null {
  if (!pin) return null;
  const { id, title, kind, body } = pin.message;
  return {
    message_id: id,
    title: title ?? null,
    excerpt: excerptOf(kind, body),
    kind,
    pinned_at: pin.pinned_at.toISOString(),
  };
}

/**
 * Pins a message on top of its space in one statement: it locks the message row FOR SHARE and asks the rule again (a
 * live first message of this space), so a message that is deleted at the same moment never stays pinned. The space is
 * the key, so a new pin replaces the old one. False: no such message, nothing written.
 */
export async function writePin(
  tx: Prisma.TransactionClient,
  cohortId: string,
  messageId: string,
  coachId: string,
): Promise<boolean> {
  const rows = await tx.$queryRaw<{ message_id: string }[]>`
    WITH m AS (
      SELECT x."id", x."created_at", x."cohort_id" FROM "community_messages" x
      WHERE x."id" = ${messageId}::uuid AND x."cohort_id" = ${cohortId}::uuid AND x."scope" = 'cohort'
        AND x."parent_message_id" IS NULL AND x."plan_context_type" IS NULL AND x."deleted_at" IS NULL
      FOR SHARE)
    INSERT INTO "community_space_pins" ("cohort_id", "message_id", "message_created_at", "pinned_by_id", "pinned_at")
    SELECT m."cohort_id", m."id", m."created_at", ${coachId}, now() FROM m
    ON CONFLICT ("cohort_id") DO UPDATE SET "message_id" = EXCLUDED."message_id",
      "message_created_at" = EXCLUDED."message_created_at", "pinned_by_id" = EXCLUDED."pinned_by_id",
      "pinned_at" = EXCLUDED."pinned_at"
    RETURNING "message_id"::text AS "message_id"`;
  return rows.length > 0;
}

/**
 * The one coach check of titles and pins: 403 community.message.coach_only unless `userId` is the coach of the space's
 * community (CommunityAccessService.isWorkspaceCoach). Asked only after the caller may enter the space, so a stranger
 * keeps the 404 that says nothing.
 */
export async function assertSpaceCoach(
  access: CommunityAccessService,
  cohort: Pick<CommunityCohort, 'workspace_id'>,
  userId: string,
): Promise<void> {
  if (!(await access.isWorkspaceCoach(cohort.workspace_id, userId)))
    throw new ForbiddenException({ error: 'forbidden', code: 'community.message.coach_only' });
}

/**
 * The title and pin a send or an edit asks for, or null when it asks for neither (no title and `pin` not true).
 * Anyone but the space's coach is refused (403), and so is a reply (400): a title and a pin belong to a first message.
 */
export async function coachExtras(
  access: CommunityAccessService,
  cohort: Pick<CommunityCohort, 'workspace_id'>,
  userId: string,
  reply: boolean,
  asked: CoachExtras | undefined,
): Promise<{ title: string | null; pin: boolean } | null> {
  const title = asked?.title ?? null;
  const pin = asked?.pin === true;
  if (title === null && !pin) return null;
  await assertSpaceCoach(access, cohort, userId);
  if (reply) throw new BadRequestException(['a reply takes no title and no pin']);
  return { title, pin };
}

/** CHAT-PIN-BE: the coach pins one message on top of a space, and takes it down. A pin tells nobody. */
@Injectable()
export class CommunitySpacePinService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: CommunityAccessService,
    private readonly safety: CommunitySafetyService,
  ) {}

  /** PUT /community/cohorts/:cohortId/pin. Anything but a live first message of the space the coach can see is 404. */
  async pin(user: User, cohortId: string, messageId: string): Promise<{ pinned: SpacePin | null }> {
    const cohort = await this.coachedSpace(user, cohortId);
    const m = await this.prisma.communityMessage.findFirst({
      where: { id: messageId, cohort_id: cohort.id, ...LIVE_FIRST },
      select: { workspace_id: true, cohort_id: true, sender_id: true },
    });
    if (!m) throw new NotFoundException(NOT_FOUND);
    await this.safety.assertVisibleTo(user.id, m.sender_id, NOT_FOUND, placeOf(m));
    if (!(await writePin(this.prisma, cohort.id, messageId, user.id)))
      throw new NotFoundException(NOT_FOUND);
    return { pinned: pinView(await pinOf(this.prisma, cohort.id)) };
  }

  /** DELETE /community/cohorts/:cohortId/pin. A space without a pin answers the same. */
  async unpin(user: User, cohortId: string): Promise<{ pinned: null }> {
    const cohort = await this.coachedSpace(user, cohortId);
    await this.prisma.communitySpacePin.deleteMany({ where: { cohort_id: cohort.id } });
    return { pinned: null };
  }

  /** The space, for its coach: 404 for anyone it does not open to (as every route here), then 403. */
  private async coachedSpace(user: User, cohortId: string): Promise<CommunityCohort> {
    const cohort = await this.access.findCohort(cohortId);
    if (!cohort || !(await this.access.canAccessCohort(cohort, user)))
      throw new NotFoundException(NOT_FOUND);
    await assertSpaceCoach(this.access, cohort, user.id);
    return cohort;
  }
}
