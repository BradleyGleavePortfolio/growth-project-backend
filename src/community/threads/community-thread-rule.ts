/**
 * THREADS-BE: which threads a person is in and which replies there count for them, as SQL that the Activity feed
 * (community-activity.service.ts) and the list of threads (community-threads.service.ts) both start from, so the two
 * can never disagree. The rule is Activity's own (COMMUNITY-ACTIVITY-BE), moved here.
 */
import { Prisma } from '@prisma/client';

/** "sp": the given spaces (the caller's activitySpaces, without the ones they left), with their community's coach. */
export function spacesCte(spaceIds: string[]): Prisma.Sql {
  return Prisma.sql`
    "sp" AS MATERIALIZED (
      SELECT c."id", c."workspace_id", c."name", c."kind", w."coach_id"
      FROM "community_cohorts" c JOIN "community_workspaces" w ON w."id" = c."workspace_id"
      WHERE c."id" = ANY(${spaceIds}::uuid[]) AND c."kind" IN ('chat', 'announcement'))`;
}

/** The author of row `m`, in a space of "sp", may be shown: no block either way, still there and not banned. */
export function authorShown(userId: string, m: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`(NOT app.users_in_block(${userId}, ${m}."sender_id")
    AND app.community_author_stays("sp"."workspace_id", "sp"."id", ${m}."sender_id")
    AND app.community_author_unbanned("sp"."workspace_id", ${m}."sender_id"))`;
}

/**
 * "thr", after "sp": the threads the person is in, by first message. In one is who wrote its first message, answered
 * in it or follows it (community_thread_prefs); never one they left. The first message is live and its author shown.
 * `counts_from`: a reply by someone else counts when it is later than this: every reply to the person's own message;
 * else those after their first answer; in a thread followed again those after that moment; none (null) while muted.
 * MATERIALIZED, step by step: the author's checks run once for each of these threads, never for each message.
 */
export function myThreadsCte(userId: string): Prisma.Sql {
  return Prisma.sql`
    "own" AS MATERIALIZED (
      SELECT o."parent_message_id" AS "id", min(o."created_at") AS "first"
      FROM "community_messages" o
      WHERE o."sender_id" = ${userId} AND o."parent_message_id" IS NOT NULL
        AND o."cohort_id" IN (SELECT "id" FROM "sp") AND o."scope" = 'cohort' AND o."plan_context_type" IS NULL
      GROUP BY o."parent_message_id"),
    "mine" AS MATERIALIZED (
      SELECT a."id" FROM "community_messages" a
        WHERE a."sender_id" = ${userId} AND a."parent_message_id" IS NULL AND a."cohort_id" IN (SELECT "id" FROM "sp")
      UNION SELECT "id" FROM "own"
      UNION SELECT f."thread_message_id" FROM "community_thread_prefs" f
        WHERE f."user_id" = ${userId} AND f."state" = 'followed'),
    "firsts" AS MATERIALIZED (
      SELECT t."id", t."cohort_id", t."sender_id", t."kind"::text AS "message_kind", t."title", t."body",
        tp."state" IS NOT DISTINCT FROM 'muted' AS "muted",
        CASE WHEN tp."state" = 'muted' THEN NULL WHEN tp."state" = 'followed' THEN tp."since"
          WHEN t."sender_id" = ${userId} THEN '-infinity'::timestamptz ELSE "own"."first" END AS "counts_from"
      FROM "mine" JOIN "community_messages" t ON t."id" = "mine"."id"
      LEFT JOIN "own" ON "own"."id" = t."id"
      LEFT JOIN "community_thread_prefs" tp ON tp."user_id" = ${userId} AND tp."thread_message_id" = t."id"
      WHERE t."scope" = 'cohort' AND t."plan_context_type" IS NULL AND t."deleted_at" IS NULL
        AND t."parent_message_id" IS NULL AND tp."state" IS DISTINCT FROM 'left'),
    "thr" AS MATERIALIZED (
      SELECT f.* FROM "firsts" f JOIN "sp" ON "sp"."id" = f."cohort_id"
      WHERE f."sender_id" = ${userId} OR ${authorShown(userId, Prisma.sql`f`)})`;
}

/** A space on Mute all now, from its row `r` of community_space_reads: chosen, or a silence running (notifySettingOf's
 *  effective mode, in SQL). Its replies stay out of a badge (owner #168-16 MUTE-BADGE). */
export const SPACE_MUTED = Prisma.sql`(COALESCE(r."notify_mode", CASE WHEN "sp"."kind" = 'announcement' THEN 'all' ELSE 'mute_low' END) = 'mute_all'
  OR COALESCE(r."silenced_until", '-infinity'::timestamptz) > now())`;
