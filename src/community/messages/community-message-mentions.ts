/**
 * COMMUNITY-MENTIONS-BE (203-D62, #203-E124; it feeds S2_c11_activity): whom a space chat message names, behind
 * FEATURE_COMMUNITY_MENTIONS (off unless "true"). The send's `mentioned_user_ids` pass `mentionable` at the moment of
 * sending and are written with the message (community_message_mentions, 20270502012500); every read and answer of
 * the message carries them through `mentionsFor`, as the reader may see them now. Activity's `men` source
 * (community-activity.service.ts) and the mention push (space-push-policy.ts) read the same rows.
 */
import type { PrismaService } from '../../prisma.service';
import { fullNamesFor } from '../community-space-access';
import { memberName } from '../member-display-name';

export const mentionsOn = (): boolean => process.env.FEATURE_COMMUNITY_MENTIONS === 'true';

/** The most people one message names (CreateMessageDto.mentioned_user_ids). */
export const MENTIONS_MAX = 20;

/** A person a message names: their id and the name the chat shows this reader for them. */
export interface MessageMention {
  id: string;
  name: string;
}

/**
 * At sending: of `ids`, each person once who is not the sender, can read the space now (app.community_can_access:
 * a ban, a move to another coach or a lost package closes it), has not left it, and is in no block either way with
 * the sender, in the order asked. Any other id is dropped without a word: a 400 would tell the sender of a block, a
 * ban or a departure. One round trip.
 */
export async function mentionable(
  prisma: PrismaService,
  cohortId: string,
  senderId: string,
  ids: readonly string[],
): Promise<string[]> {
  const asked = [...new Set(ids)].filter((id) => id !== senderId);
  if (asked.length === 0) return [];
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT u."id" FROM "User" u
    WHERE u."id" = ANY(${asked}::text[])
      AND app.community_can_access(${cohortId}::uuid, u."id")
      AND NOT EXISTS (SELECT 1 FROM "community_space_reads" r
                      WHERE r."cohort_id" = ${cohortId}::uuid AND r."user_id" = u."id" AND r."left_at" IS NOT NULL)
      AND NOT app.users_in_block(${senderId}, u."id")`;
  const kept = new Set(rows.map((r) => r.id));
  return asked.filter((id) => kept.has(id));
}

/**
 * At reading: whom each of these live messages names, as `viewerId` may see them now: the person named can read the
 * space now (app.community_can_access), has not left it, and is in no block either way with the reader. Each with
 * the name the chat shows this reader (#C6-NAMES-EVERYWHERE: memberName with fullNamesFor). The caller asks only for
 * rows the reader may read in the space: none for a deleted or removed row or a row read from outside the space.
 */
export async function mentionsFor(
  prisma: PrismaService,
  viewerId: string,
  workspaceId: string,
  messageIds: readonly string[],
): Promise<Map<string, MessageMention[]>> {
  const out = new Map<string, MessageMention[]>();
  if (messageIds.length === 0) return out;
  const rows = await prisma.$queryRaw<
    { message_id: string; user_id: string; cohort_id: string; name: string | null }[]
  >`
    SELECT mm."message_id"::text AS "message_id", mm."user_id", mm."cohort_id"::text AS "cohort_id", u."name"
    FROM "community_message_mentions" mm JOIN "User" u ON u."id" = mm."user_id"
    WHERE mm."message_id" = ANY(${[...messageIds]}::uuid[])
      AND app.community_can_access(mm."cohort_id", mm."user_id")
      AND NOT EXISTS (SELECT 1 FROM "community_space_reads" r
                      WHERE r."cohort_id" = mm."cohort_id" AND r."user_id" = mm."user_id" AND r."left_at" IS NOT NULL)
      AND NOT app.users_in_block(${viewerId}, mm."user_id")
    ORDER BY mm."created_at", mm."user_id"`;
  if (rows.length === 0) return out;
  const full = await fullNamesFor(
    prisma,
    viewerId,
    workspaceId,
    rows.map((r) => [r.cohort_id, r.user_id] as const),
  );
  for (const r of rows) {
    const named = out.get(r.message_id) ?? [];
    named.push({ id: r.user_id, name: memberName(r.name, full(r.cohort_id, r.user_id)) });
    out.set(r.message_id, named);
  }
  return out;
}
